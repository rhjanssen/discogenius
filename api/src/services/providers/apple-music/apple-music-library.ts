import type {
  ProviderArtist,
  ProviderImportSelection,
  ProviderImportSource,
  ProviderImportSourceList,
  ProviderTrack,
} from "../streaming-provider.js";
import { summarizeFavorites } from "../favorites-summary.js";
import { ProviderRateLimitError } from "../provider-request-state.js";
import { appleMusicApiRequest, storefrontFor, type AppleMusicApiOptions } from "./apple-music-api.js";
import { mapAppleArtist, mapAppleTrack, renderAppleArtwork } from "./apple-music-catalog.js";

interface AppleResource<A = Record<string, unknown>> {
  id: string;
  type: string;
  href?: string;
  attributes?: A;
  relationships?: Record<string, { data?: AppleResource[] }>;
}

interface AppleDataResponse<A = Record<string, unknown>> {
  data?: AppleResource<A>[];
  next?: string;
}

interface AppleArtwork {
  url?: string;
  width?: number;
  height?: number;
}

function nextEndpoint(next: string | undefined): string | null {
  const value = String(next || "").trim();
  if (!value) {
    return null;
  }
  if (value.startsWith("http") || value.startsWith("/")) {
    return value;
  }
  return `/${value.replace(/^\/+/, "")}`;
}

async function fetchAllPages<A>(
  firstEndpoint: string,
  options: AppleMusicApiOptions,
  maxPages = 20,
): Promise<AppleResource<A>[]> {
  const rows: AppleResource<A>[] = [];
  let endpoint: string | null = firstEndpoint;
  let pages = 0;
  while (endpoint && pages < maxPages) {
    const response = await appleMusicApiRequest<AppleDataResponse<A>>(endpoint, options);
    rows.push(...(response.data ?? []));
    endpoint = nextEndpoint(response.next);
    pages += 1;
  }
  return rows;
}

function resourceCatalogRelationship(resource: AppleResource): AppleResource | null {
  return resource.relationships?.catalog?.data?.[0] ?? null;
}

function normalizeNameKey(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function mapLibraryArtist(resource: AppleResource): ProviderArtist {
  const catalogArtist = resourceCatalogRelationship(resource);
  if (catalogArtist?.type === "artists") {
    const artist = mapAppleArtist(catalogArtist);
    return {
      ...artist,
      raw: { library: resource, catalog: catalogArtist },
    };
  }

  const attrs = (resource.attributes ?? {}) as {
    name?: string;
    artistName?: string;
    url?: string;
    artwork?: AppleArtwork;
  };
  const name = attrs.name || attrs.artistName || "Unknown Artist";
  return {
    providerId: String(resource.id || `library-artist:${normalizeNameKey(name)}`),
    name,
    picture: renderAppleArtwork(attrs.artwork, 750),
    url: attrs.url,
    raw: resource,
  };
}

function uniqueArtists(artists: ProviderArtist[]): ProviderArtist[] {
  const seen = new Set<string>();
  const result: ProviderArtist[] = [];
  for (const artist of artists) {
    const key = artist.providerId
      ? `id:${artist.providerId}`
      : `name:${normalizeNameKey(artist.name)}`;
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(artist);
  }
  return result;
}

/** Apple playlist descriptions are often multi-paragraph editorial copy — keep list rows short. */
const IMPORT_LIST_SUBTITLE_MAX = 96;

function appleDescriptionText(description: { standard?: string } | string | undefined): string | null {
  if (typeof description === "string") {
    return description;
  }
  return description?.standard || null;
}

function trackCountSubtitle(trackCount: number | undefined): string | null {
  if (typeof trackCount !== "number" || !Number.isFinite(trackCount) || trackCount < 0) {
    return null;
  }
  return `${trackCount} track${trackCount === 1 ? "" : "s"}`;
}

/**
 * List-row subtitle candidate: strip HTML, take the first line, omit multi-paragraph
 * editorial blobs, and truncate leftover single-line copy.
 */
export function shortImportListSubtitle(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const withBreaks = String(raw)
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*p\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  const lines = withBreaks
    .split(/\r?\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return null;
  }
  // Multi-paragraph / multi-line editorial (e.g. Made for You magazine copy) — omit.
  if (lines.length > 1) {
    return null;
  }
  const text = lines[0];
  if (text.length > IMPORT_LIST_SUBTITLE_MAX) {
    return `${text.slice(0, IMPORT_LIST_SUBTITLE_MAX - 1).trimEnd()}…`;
  }
  return text;
}

function mapPlaylistList(resource: AppleResource): ProviderImportSourceList {
  const attrs = (resource.attributes ?? {}) as {
    name?: string;
    description?: { standard?: string } | string;
    artwork?: AppleArtwork;
    trackCount?: number;
  };
  return {
    id: resource.id,
    title: attrs.name || "Apple Music playlist",
    subtitle: shortImportListSubtitle(appleDescriptionText(attrs.description)) || trackCountSubtitle(attrs.trackCount),
    image: renderAppleArtwork(attrs.artwork, 640),
    itemCount: attrs.trackCount ?? null,
  };
}

/** A recommendation is a row of the start page; it can hold several playlists, next to albums. */
function mapRecommendationLists(recommendation: AppleResource, includedById: Map<string, AppleResource>): ProviderImportSourceList[] {
  return (recommendation.relationships?.contents?.data ?? [])
    .filter((entry) => entry.type === "playlists" && entry.id)
    .map((entry) => mapRecommendedPlaylist(recommendation, includedById.get(entry.id) ?? entry));
}

function mapRecommendedPlaylist(recommendation: AppleResource, playlist: AppleResource): ProviderImportSourceList {
  const attrs = (playlist.attributes ?? {}) as {
    name?: string;
    description?: { standard?: string } | string;
    artwork?: AppleArtwork;
    trackCount?: number;
  };
  const recommendationAttrs = (recommendation.attributes ?? {}) as {
    title?: string;
    reason?: { stringForDisplay?: string };
  };
  return {
    id: playlist.id,
    title: attrs.name || recommendationAttrs.title || "Apple Music mix",
    subtitle:
      shortImportListSubtitle(recommendationAttrs.reason?.stringForDisplay)
      || shortImportListSubtitle(appleDescriptionText(attrs.description))
      || trackCountSubtitle(attrs.trackCount),
    image: renderAppleArtwork(attrs.artwork, 640),
    itemCount: attrs.trackCount ?? null,
    personal: playlist.id.startsWith("pl.pm-"),
  };
}

/**
 * A song in the user's library points to the song in the catalogue. Without
 * that link its own id is a library id, which nothing else can look up.
 */
function mapListTrack(resource: AppleResource): ProviderTrack {
  const catalog = resourceCatalogRelationship(resource);
  if (catalog) return mapAppleTrack(catalog);
  const track = mapAppleTrack(resource);
  return resource.type.startsWith("library-") ? { ...track, providerId: "" } : track;
}

async function getLibrarySongsSummary(options: AppleMusicApiOptions) {
  const page = await appleMusicApiRequest<{ data?: AppleResource[]; meta?: { total?: number } }>(
    "/v1/me/library/songs?limit=1&sort=-dateAdded", options,
  );
  const newest = page.data?.[0]?.attributes as { artwork?: AppleArtwork } | undefined;
  return { itemCount: page.meta?.total ?? page.data?.length ?? 0, image: renderAppleArtwork(newest?.artwork, 640) };
}

export async function getAppleImportSources(options: AppleMusicApiOptions = {}): Promise<ProviderImportSource[]> {
  const sources: ProviderImportSource[] = [
    {
      category: "library-artists",
      label: "Library artists",
      description: "Artists from your Apple Music library",
      requiresListSelection: false,
    },
    {
      category: "favorite-tracks",
      label: "Library songs",
      description: "Distinct artists from songs saved in your Apple Music library",
      requiresListSelection: false,
      summary: await summarizeFavorites("Apple Music", () => getLibrarySongsSummary(options)),
    },
  ];

  try {
    const playlists = await fetchAllPages<Record<string, unknown>>("/v1/me/library/playlists?limit=100", options, 10);
    if (playlists.length > 0) {
      sources.push({
        category: "playlist",
        label: "Playlists",
        description: "Artists from an Apple Music playlist",
        requiresListSelection: true,
        lists: playlists.map(mapPlaylistList),
      });
    }
  } catch (error) {
    if (error instanceof ProviderRateLimitError) throw error;
    console.warn("[AppleMusicProvider] Failed to list library playlists for import:", error);
  }

  try {
    const response = await appleMusicApiRequest<{
      data?: AppleResource[];
      included?: AppleResource[];
    }>("/v1/me/recommendations?limit=25&include=contents", options);
    const includedById = new Map((response.included ?? []).map((resource) => [resource.id, resource]));
    const lists = [...new Map((response.data ?? [])
      .flatMap((entry) => mapRecommendationLists(entry, includedById))
      .map((list) => [list.id, list])).values()];
    if (lists.length > 0) {
      sources.push({
        category: "mix",
        label: "Made for You",
        description: "Artists from an Apple Music personalized mix or recommendation playlist",
        requiresListSelection: true,
        lists,
      });
    }
  } catch (error) {
    if (error instanceof ProviderRateLimitError) throw error;
    console.warn("[AppleMusicProvider] Failed to list Apple Music recommendations for import:", error);
  }

  return sources;
}

export async function getAppleArtistsForImportSource(
  selection: ProviderImportSelection,
  options: AppleMusicApiOptions = {},
): Promise<ProviderArtist[]> {
  if (selection.category === "library-artists") {
    const artists = await fetchAllPages<Record<string, unknown>>("/v1/me/library/artists?limit=100&include=catalog", options);
    return uniqueArtists(artists.map(mapLibraryArtist));
  }

  throw new Error(`Apple Music does not support import source: ${selection.category}`);
}

export async function getAppleTracksForImportSource(
  selection: ProviderImportSelection,
  options: AppleMusicApiOptions = {},
): Promise<ProviderTrack[]> {
  const listId = encodeURIComponent(selection.listId || "");
  let endpoint: string;
  if (selection.category === "favorite-tracks") {
    endpoint = "/v1/me/library/songs?limit=100&include=catalog";
  } else if (selection.category === "playlist") {
    if (!listId) throw new Error("An Apple Music playlist must be selected");
    endpoint = `/v1/me/library/playlists/${listId}/tracks?limit=100&include=catalog`;
  } else if (selection.category === "mix") {
    if (!listId) throw new Error("An Apple Music mix playlist must be selected");
    endpoint = `/v1/catalog/${storefrontFor(options.token)}/playlists/${listId}/tracks?limit=100&include=artists`;
  } else {
    throw new Error(`Apple Music does not support import source: ${selection.category}`);
  }
  return (await fetchAllPages<Record<string, unknown>>(endpoint, options)).map(mapListTrack);
}
