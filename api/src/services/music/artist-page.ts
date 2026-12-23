import type { ArtistContract } from "../../contracts/catalog.js";
import { getCachedCatalogArtist } from "../catalog/catalog-artist-cache.js";
import { runRead } from "../database/read-workers.js";
import { getCoverArtArchiveReleaseGroupUrl, mediaCoverProxyUrl } from "../metadata/media-cover-service.js";
import { resolveArtistDisplayName } from "../metadata/artist-locale-names.js";
import { servarrMetadata, type LidarrArtist } from "../metadata/servarr-metadata.js";
import { VARIOUS_ARTISTS_MBID } from "../metadata/various-artists.js";
import { isMusicBrainzMbid } from "../../utils/mbid.js";
import { withTimeout } from "../../utils/timeout.js";
import {
    ArtistQueryService,
    mapReleaseGroupCard,
    releaseGroupModuleRows,
    type ArtistPageSections,
} from "./artist-query-service.js";
import { getConfigSection } from "../config/config.js";

const CATALOG_TIMEOUT_MS = 10_000;

/**
 * An artist nobody follows is known to the database only through the albums they
 * are credited on. The page shows what the catalogue knows, and on top of that
 * what this library has. Browsing stores nothing: following the artist does.
 */
export async function loadArtistPage(artistId: string, sections: ArtistPageSections): Promise<any | null> {
    const local = await runRead("artistPage", artistId, sections);
    if (local?.artist.memberships.length && !local.needs_scan) return local;
    // The catalogue adds to a known artist only with the albums; the rest of the page does not wait for it.
    if (local && !sections.includeReleaseGroups) return local;

    const mbid = String(local?.artist.mbid ?? artistId);
    const catalog = await catalogArtist(mbid);
    if (!catalog) return local;

    const page = local ?? emptyPage(mbid);
    const display = catalogDisplay(catalog);
    const localCards = (page.rows as any[]).flatMap((row) => row.modules)
        .filter((module) => module.type !== "TRACK_LIST" && module.type !== "VIDEO_LIST")
        .flatMap((module) => module.items);
    const cards = sections.includeReleaseGroups
        ? withCatalogAlbums(localCards, catalog, { artistId: mbid, artistName: display.name })
        : [];

    return {
        ...page,
        artist: {
            ...page.artist,
            name: display.name,
            type: page.artist.type ?? catalog.type ?? null,
            picture: display.picture ?? page.artist.picture,
            cover_image_url: display.fanart ?? page.artist.cover_image_url,
            overview: page.artist.overview ?? display.overview,
            bio: page.artist.bio ?? display.overview,
        },
        rows: [
            ...page.rows.filter((row: any) => row.modules[0].type === "TRACK_LIST"),
            ...releaseGroupModuleRows(cards),
            ...page.rows.filter((row: any) => row.modules[0].type === "VIDEO_LIST"),
        ],
        album_count: cards.length,
    };
}

export async function loadArtist(artistId: string): Promise<ArtistContract | null> {
    const local = ArtistQueryService.getArtistById(artistId);
    if (local?.memberships?.length && local.last_scanned) return local;

    const catalog = await catalogArtist(local?.id ?? artistId);
    if (!catalog) return local;
    const display = catalogDisplay(catalog);
    return {
        ...(local ?? { ...emptyPage(artistId).artist, album_count: (catalog.Albums ?? []).length }),
        name: display.name,
        picture: display.picture ?? local?.picture,
        cover_image_url: display.fanart ?? local?.cover_image_url,
        bio: local?.bio ?? display.overview,
        biography: local?.biography ?? display.overview,
    };
}

async function catalogArtist(mbid: string): Promise<LidarrArtist | null> {
    if (!isMusicBrainzMbid(mbid) || mbid === VARIOUS_ARTISTS_MBID) return null;
    try {
        return await withTimeout(getCachedCatalogArtist(mbid), CATALOG_TIMEOUT_MS, `Catalog lookup of artist ${mbid}`);
    } catch (error) {
        console.warn(`[Catalog] Could not load artist ${mbid}:`, error);
        return null;
    }
}

function catalogDisplay(artist: LidarrArtist) {
    const poster = mediaCoverProxyUrl(servarrMetadata.getArtistImageUrl(artist, "Poster"));
    return {
        name: resolveArtistDisplayName(artist.id, artist.artistname, artist.sortname),
        overview: artist.overview || null,
        picture: poster,
        fanart: mediaCoverProxyUrl(servarrMetadata.getArtistImageUrl(artist, "Fanart")) ?? poster,
    };
}

function withCatalogAlbums(localCards: any[], artist: LidarrArtist, owner: { artistId: string; artistName: string }): any[] {
    const known = new Set(localCards.map((card) => card.id));
    const includeSpatial = getConfigSection("filtering").include_spatial === true;
    const catalogCards = (artist.Albums ?? [])
        .filter((album) => album.Id && !known.has(album.Id))
        .map((album) => {
            const cover = mediaCoverProxyUrl(
                servarrMetadata.getAlbumImageUrl(album) || getCoverArtArchiveReleaseGroupUrl(album.Id),
            );
            return {
                ...mapReleaseGroupCard({
                    mbid: album.Id,
                    title: album.Title,
                    primary_type: album.Type || null,
                    secondary_types: JSON.stringify(album.SecondaryTypes || []),
                    first_release_date: album.ReleaseDate || null,
                }, { ...owner, includeSpatial }),
                cover,
                cover_id: cover,
                cover_art_url: cover,
            };
        });
    return [...localCards, ...catalogCards]
        .sort((left, right) => String(right.release_date || "").localeCompare(String(left.release_date || "")));
}

function emptyPage(artistMbid: string): any {
    return {
        artist: {
            id: artistMbid,
            mbid: artistMbid,
            type: null,
            files: [],
            downloaded: 0,
            is_monitored: false,
            policy: null,
            memberships: [],
            is_downloaded: false,
            last_scanned: null,
        },
        rows: [],
        needs_scan: true,
        album_count: 0,
        monitored_album_count: 0,
    };
}
