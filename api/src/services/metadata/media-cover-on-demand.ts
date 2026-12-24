import pLimit from "p-limit";
import { db } from "../../database.js";
import { isMusicBrainzMbid } from "../../utils/mbid.js";
import { withTimeout } from "../../utils/timeout.js";
import { getCachedCatalogArtist } from "../catalog/catalog-artist-cache.js";
import { fetchArtworkWithFallbacks } from "./media-cover-image.js";
import {
  getServarrMetadataArtistImageUrl, resolveAlbumArtwork, resolveArtistArtwork, resolveEditionArtwork, resolveVideoArtwork,
} from "./media-cover-service.js";

export type OnDemandCover = { entity: "Album" | "Edition" | "Artist" | "Video"; id: string; coverType: string };

/** A browser waits on few images at a time: a slow archive must not hold up the page. */
const REQUEST_WAIT_MS = 10_000;
const RETRY_AFTER_MS = 10 * 60_000;

const KNOWN_SQL = {
  Album: "SELECT 1 FROM Albums WHERE mbid = ?",
  Edition: "SELECT 1 FROM AlbumEditions WHERE mbid = ?",
  Artist: "SELECT 1 FROM ArtistMetadata WHERE mbid = ?",
  Video: "SELECT 1 FROM Recordings WHERE id = ? AND is_video = 1",
} as const;

const limit = pLimit(4);
const running = new Map<string, Promise<void>>();
/** Only covers that were not stored are asked for again. */
const triedAt = new Map<string, number>();

/**
 * Store a cover the first time something shows it. Refresh stores those of
 * monitored music ahead of time; the rest of a discography is only fetched when
 * someone looks at it.
 */
export async function fetchMissingCover(cover: OnDemandCover): Promise<void> {
  if (cover.coverType !== (cover.entity === "Artist" ? "poster" : "cover")) return;
  const key = `${cover.entity}:${cover.id}:${cover.coverType}`;
  if (Date.now() - (triedAt.get(key) ?? -Infinity) < RETRY_AFTER_MS) return;
  if (!running.has(key)) {
    if (!db.prepare(KNOWN_SQL[cover.entity]).get(cover.id)) return;
    running.set(key, limit(async () => { await store(cover); })
      .catch((error) => {
        console.warn(`[MediaCover] Could not fetch the cover of ${key}:`, error instanceof Error ? error.message : error);
      })
      .finally(() => {
        triedAt.set(key, Date.now());
        running.delete(key);
      }));
  }
  await withTimeout(running.get(key)!, REQUEST_WAIT_MS, `Cover of ${key}`).catch(() => undefined);
}

/** The picture of an artist the database does not know, as Discover suggests them. It is passed on, not stored. */
export async function fetchUnknownArtistPoster(mbid: string): Promise<{ bytes: Buffer; extension: string } | null> {
  if (!isMusicBrainzMbid(mbid) || db.prepare(KNOWN_SQL.Artist).get(mbid)) return null;
  return limit(async () => {
    const url = getServarrMetadataArtistImageUrl(await getCachedCatalogArtist(mbid), "Poster");
    return url ? fetchArtworkWithFallbacks(url) : null;
  }).catch((error) => {
    console.warn(`[MediaCover] Could not fetch the picture of artist ${mbid}:`, error instanceof Error ? error.message : error);
    return null;
  });
}

function store({ entity, id }: OnDemandCover): Promise<string | null> {
  if (entity === "Album") return resolveAlbumArtwork({ albumMbid: id });
  if (entity === "Edition") return resolveEditionArtwork({ releaseMbid: id });
  if (entity === "Video") return resolveVideoArtwork({ videoId: id });
  return resolveArtistArtwork({ artistMbid: id });
}
