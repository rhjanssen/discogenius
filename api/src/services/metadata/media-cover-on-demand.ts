import pLimit from "p-limit";
import { db } from "../../database.js";
import { withTimeout } from "../../utils/timeout.js";
import {
  resolveAlbumArtwork, resolveArtistArtwork, resolveEditionArtwork, resolveVideoArtwork,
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

const ARTIST_COVER_TYPES = new Set(["poster", "fanart", "banner", "logo"]);

const limit = pLimit(4);
const running = new Map<string, Promise<void>>();
const failedAt = new Map<string, number>();

/**
 * Store a cover the first time something shows it. Refresh stores those of
 * monitored music ahead of time; the rest of a discography is only fetched when
 * someone looks at it.
 */
export async function fetchMissingCover(cover: OnDemandCover): Promise<void> {
  if (!(cover.entity === "Artist" ? ARTIST_COVER_TYPES.has(cover.coverType) : cover.coverType === "cover")) return;
  const key = `${cover.entity}:${cover.id}:${cover.coverType}`;
  if (Date.now() - (failedAt.get(key) ?? -Infinity) < RETRY_AFTER_MS) return;
  if (!running.has(key)) {
    if (!db.prepare(KNOWN_SQL[cover.entity]).get(cover.id)) return;
    running.set(key, limit(() => store(cover))
      .then((stored) => { if (stored) failedAt.delete(key); else failedAt.set(key, Date.now()); })
      .catch((error) => {
        failedAt.set(key, Date.now());
        console.warn(`[MediaCover] Could not fetch the cover of ${key}:`, error instanceof Error ? error.message : error);
      })
      .finally(() => running.delete(key)));
  }
  await withTimeout(running.get(key)!, REQUEST_WAIT_MS, `Cover of ${key}`).catch(() => undefined);
}

function store({ entity, id, coverType }: OnDemandCover): Promise<string | null> {
  if (entity === "Album") return resolveAlbumArtwork({ albumMbid: id });
  if (entity === "Edition") return resolveEditionArtwork({ releaseMbid: id });
  if (entity === "Video") return resolveVideoArtwork({ videoId: id });
  return resolveArtistArtwork({ artistMbid: id, preferredCoverTypes: coverType });
}
