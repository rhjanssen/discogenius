import type { LidarrArtist } from "../metadata/servarr-metadata.js";

// Browsing an artist that is not in the library reads catalog JSON from here
// instead of writing it into SQLite (Lidarr/Aurral pattern). Bulk catalog
// writes start only when the artist is monitored.
const FRESH_MS = 10 * 60_000;
const MAX_ENTRIES = 100;

const entries = new Map<string, { artist: LidarrArtist; expiresAt: number }>();
const inflight = new Map<string, Promise<LidarrArtist>>();

async function fetchCatalogArtist(artistMbid: string): Promise<LidarrArtist> {
  const { catalogProviderRegistry } = await import("./index.js");
  const artist = await catalogProviderRegistry.getActive().getArtist(artistMbid);
  if (Array.isArray(artist.images) && artist.images.length > 0) {
    return artist;
  }
  // MusicBrainz serves no artist art or overview; Servarr aggregates them.
  // Same supplement syncArtist applies, read-only here.
  try {
    const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
    const supplemental = await servarrMetadata.getArtistInfo(artistMbid);
    return {
      ...artist,
      images: supplemental.images ?? [],
      overview: artist.overview || supplemental.overview,
    };
  } catch {
    return artist;
  }
}

/** One in-flight catalog fetch per artist; concurrent callers share it. */
export async function getCachedCatalogArtist(artistMbid: string): Promise<LidarrArtist> {
  const { catalogProviderRegistry } = await import("./index.js");
  const key = `${catalogProviderRegistry.getActive().id}:${artistMbid.toLowerCase()}`;
  const cached = entries.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.artist;
  }

  const pending = inflight.get(key);
  if (pending) {
    return pending;
  }

  const request = fetchCatalogArtist(artistMbid)
    .then((artist) => {
      entries.delete(key);
      entries.set(key, { artist, expiresAt: Date.now() + FRESH_MS });
      while (entries.size > MAX_ENTRIES) {
        entries.delete(entries.keys().next().value as string);
      }
      return artist;
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, request);
  return request;
}
