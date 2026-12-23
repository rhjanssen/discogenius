import { db } from "../../database.js";
import { emitLibraryUpdated } from "../commands/app-events.js";
import { RefreshAlbumService } from "../music/refresh-album-service.js";
import { isMusicBrainzMbid } from "../../utils/mbid.js";
import { withTimeout } from "../../utils/timeout.js";
import { servarrMetadata } from "./servarr-metadata.js";

const CATALOG_TIMEOUT_MS = 10_000;

/** Requests for one album share the fetch that is running. */
const running = new Map<string, Promise<void>>();

/**
 * Put an album somebody opens in the catalogue, with its editions. Search,
 * Discover and artist pages list albums the catalogue does not hold yet. The
 * read of the page itself never writes: it runs on a read-only connection.
 */
export async function ensureAlbumInCatalog(albumMbid: string): Promise<void> {
    if (!isMusicBrainzMbid(albumMbid) || hasEditions(albumMbid)) return;
    let sync = running.get(albumMbid);
    if (!sync) {
        const artist = db.prepare("SELECT artist_mbid FROM Albums WHERE mbid = ?").get(albumMbid) as
            { artist_mbid: string } | undefined;
        sync = servarrMetadata.syncReleaseGroup(albumMbid, artist?.artist_mbid ?? "")
            .finally(() => running.delete(albumMbid));
        running.set(albumMbid, sync);
    }
    try {
        await withTimeout(sync, CATALOG_TIMEOUT_MS, `Catalog lookup of album ${albumMbid}`);
    } catch (error) {
        console.warn(`[Catalog] Could not load album ${albumMbid}:`, error);
    }
}

function hasEditions(albumMbid: string): boolean {
    return db.prepare("SELECT 1 FROM AlbumEditions WHERE release_group_mbid = ? LIMIT 1").get(albumMbid) !== undefined;
}

/**
 * Look up the review of an album that has none yet. The page does not wait for
 * it; an album that gets one tells the screens to read it again.
 */
export async function fetchMissingAlbumReview(albumMbid: string): Promise<void> {
    const album = db.prepare("SELECT review_text, review_last_updated FROM Albums WHERE mbid = ?").get(albumMbid) as
        { review_text: string | null; review_last_updated: string | null } | undefined;
    if (!album || album.review_text?.trim() || album.review_last_updated) return;
    try {
        if (await RefreshAlbumService.refreshCanonicalAlbumReview(albumMbid)) {
            emitLibraryUpdated({ reason: "album-review", releaseGroupMbids: [albumMbid] });
        }
    } catch (error) {
        console.warn(`[Catalog] Could not look up the review of album ${albumMbid}:`, error);
    }
}
