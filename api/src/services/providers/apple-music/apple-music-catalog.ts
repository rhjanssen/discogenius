import {
  ProviderAlbum,
  ProviderArtist,
  ProviderSearchResults,
  ProviderTrack,
  ProviderVideo,
} from "../streaming-provider.js";
import { appleMusicApiAllPages, appleMusicApiRequest, AppleMusicApiOptions, storefrontFor } from "./apple-music-api.js";
import { appleVideoQualityTag } from "./apple-music-quality.js";
import { appleVideoQualityFromAttributes } from "./apple-music-video-probe.js";

/**
 * Apple Music catalog resources are JSON:API-style objects:
 *   { id, type, attributes: {...}, relationships?: {...} }
 * This module fetches them and maps them into the provider-neutral DTOs.
 */

interface AppleResource<A = Record<string, unknown>> {
  id: string;
  type: string;
  href?: string;
  attributes?: A;
  relationships?: Record<string, { data?: AppleResource[] }>;
}

interface AppleArtwork {
  url?: string;
  width?: number;
  height?: number;
}

/** Apple artwork URLs are templates with {w}/{h} placeholders. */
export function renderAppleArtwork(
  artwork: AppleArtwork | undefined | null,
  size = 640,
  height?: number,
): string | null {
  if (!artwork?.url) return null;
  const width = size;
  const resolvedHeight = height ?? size;
  return artwork.url
    .replace(/\{w\}/g, String(width))
    .replace(/\{h\}/g, String(resolvedHeight))
    .replace(/\{f\}/g, "jpg");
}

/** Render Apple's advertised source dimensions, with a large safe fallback. */
export function renderAppleArtworkOrigin(
  artwork: AppleArtwork | undefined | null,
  fallbackWidth = 3000,
  fallbackHeight = fallbackWidth,
): string | null {
  const width = Number(artwork?.width);
  const height = Number(artwork?.height);
  return renderAppleArtwork(
    artwork,
    Number.isFinite(width) && width > 0 ? width : fallbackWidth,
    Number.isFinite(height) && height > 0 ? height : fallbackHeight,
  );
}

/**
 * Prefer square editorial motion art when Apple returns `extend=editorialVideo`.
 * Values are usually HLS (.m3u8) URLs suitable for ffmpeg remux to MP4.
 */
export function extractAppleEditorialVideoUrl(attributes: Record<string, unknown> | undefined | null): string | null {
  const editorial = (attributes as {
    editorialVideo?: {
      motionDetailSquare?: { video?: string };
      motionSquareVideo1x1?: { video?: string };
    };
  } | undefined)?.editorialVideo;
  const square = editorial?.motionDetailSquare?.video || editorial?.motionSquareVideo1x1?.video;
  const url = String(square || "").trim();
  return url || null;
}

/**
 * Apple catalog `editorialNotes` (artist bio / album blurb). Prefer the longer
 * `standard` note, then `short`. Strip simple HTML so NFO/UI get plain text.
 */
export function extractAppleEditorialNotes(attributes: Record<string, unknown> | undefined | null): string | null {
  const notes = (attributes as {
    editorialNotes?: { standard?: string; short?: string; tagline?: string };
  } | undefined)?.editorialNotes;
  const raw = String(notes?.standard || notes?.short || notes?.tagline || "").trim();
  if (!raw) {
    return null;
  }
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim() || null;
}

function audioTraits(attributes: Record<string, unknown> | undefined): string[] {
  const traits = (attributes as { audioTraits?: unknown })?.audioTraits;
  if (Array.isArray(traits)) return traits.map((t) => String(t));
  const variants = (attributes as { audioVariants?: unknown })?.audioVariants;
  if (Array.isArray(variants)) return variants.map((v) => String(v));
  return [];
}

/**
 * Apple lists `audioTraits` lowest-fidelity first (e.g. ["lossy-stereo",
 * "lossless", "hi-res-lossless", "atmos"]), so the FIRST trait understates a
 * hi-res album. The primary quality is the best stereo trait; Atmos/spatial
 * availability stays visible through the full `qualityTags` list.
 */
function bestAppleAudioQuality(traits: string[]): string | null {
  const set = new Set(traits.map((t) => t.toLowerCase()));
  if (set.has("hi-res-lossless") || set.has("hires-lossless")) return "HIRES_LOSSLESS";
  if (set.has("lossless")) return "LOSSLESS";
  if (set.has("lossy-stereo")) return "HIGH";
  return traits[0] || null;
}

export function mapAppleArtist(resource: AppleResource): ProviderArtist {
  const attrs = (resource.attributes ?? {}) as {
    name?: string;
    url?: string;
    artwork?: AppleArtwork;
    genreNames?: string[];
  };
  return {
    providerId: resource.id,
    name: attrs.name || "Unknown Artist",
    picture: renderAppleArtworkOrigin(attrs.artwork),
    url: attrs.url,
    raw: resource,
  };
}

/** The artists of an album, song or video. Its own text names them where Apple only gives their ids. */
function linkedArtists(resource: AppleResource, artistName: string | undefined): ProviderArtist[] {
  const linked = resource.relationships?.artists?.data ?? [];
  return linked.length === 0
    ? [{ providerId: "", name: artistName || "Unknown Artist" }]
    : linked.map((artist) => artist.attributes?.name || !artistName ? mapAppleArtist(artist) : { ...mapAppleArtist(artist), name: artistName });
}

export function mapAppleAlbum(resource: AppleResource): ProviderAlbum {
  const attrs = (resource.attributes ?? {}) as {
    name?: string;
    artistName?: string;
    artwork?: AppleArtwork;
    releaseDate?: string;
    trackCount?: number;
    upc?: string;
    isSingle?: boolean;
    isCompilation?: boolean;
    contentRating?: string;
    url?: string;
    recordLabel?: string;
    copyright?: string;
  };
  const traits = audioTraits(resource.attributes);
  const artists = linkedArtists(resource, attrs.artistName);

  let type: ProviderAlbum["type"] = "ALBUM";
  if (attrs.isSingle) type = "SINGLE";

  return {
    providerId: resource.id,
    title: attrs.name || "Unknown Album",
    artist: artists[0],
    artists,
    cover: renderAppleArtworkOrigin(attrs.artwork),
    videoCover: extractAppleEditorialVideoUrl(resource.attributes as Record<string, unknown>),
    releaseDate: attrs.releaseDate || null,
    trackCount: attrs.trackCount ?? null,
    duration: null,
    type,
    explicit: attrs.contentRating ? attrs.contentRating === "explicit" : null,
    upc: attrs.upc || null,
    copyright: attrs.copyright || null,
    quality: bestAppleAudioQuality(traits),
    qualityTags: traits,
    url: attrs.url,
    raw: resource,
  };
}

export function mapAppleTrack(resource: AppleResource): ProviderTrack {
  const attrs = (resource.attributes ?? {}) as {
    name?: string;
    artistName?: string;
    albumName?: string;
    durationInMillis?: number;
    trackNumber?: number;
    discNumber?: number;
    isrc?: string;
    contentRating?: string;
    url?: string;
    artwork?: AppleArtwork;
    releaseDate?: string;
    copyright?: string;
    playParams?: object;
  };
  const traits = audioTraits(resource.attributes);
  const albumResource = resource.relationships?.albums?.data?.[0];
  const artists = linkedArtists(resource, attrs.artistName);

  const album: ProviderAlbum = albumResource
    ? mapAppleAlbum(albumResource)
    : {
      providerId: "",
      title: attrs.albumName || "Unknown Album",
      artist: artists[0],
    };

  return {
    providerId: resource.id,
    title: attrs.name || "Unknown Track",
    artist: artists[0],
    artists,
    album,
    duration: attrs.durationInMillis != null ? Math.round(attrs.durationInMillis / 1000) : 0,
    explicit: attrs.contentRating ? attrs.contentRating === "explicit" : null,
    // Apple leaves playParams out for a song that is greyed out in its own app.
    playable: resource.attributes ? Boolean(attrs.playParams) : undefined,
    trackNumber: attrs.trackNumber ?? 0,
    volumeNumber: attrs.discNumber ?? 1,
    url: attrs.url,
    isrc: attrs.isrc || null,
    releaseDate: attrs.releaseDate || null,
    copyright: attrs.copyright || null,
    // Music-video rows in album tracklists need artwork for sidecar thumbnails.
    // Use landscape dimensions — square 1080x1080mv crops title text on posters.
    cover: resource.type === "music-videos"
      ? renderAppleArtworkOrigin(attrs.artwork, 1920, 1080)
      : renderAppleArtworkOrigin(attrs.artwork),
    quality: bestAppleAudioQuality(traits),
    qualityTags: traits,
    // Apple bundles music videos into album tracklists (type "music-videos"
    // resources between the "songs"); flag them so the import pipeline treats
    // the file as a video while keeping its album/track identity.
    isVideo: resource.type === "music-videos" || undefined,
    raw: resource,
  };
}

export function mapAppleVideo(resource: AppleResource): ProviderVideo {
  const attrs = (resource.attributes ?? {}) as {
    name?: string;
    artistName?: string;
    artwork?: AppleArtwork;
    releaseDate?: string;
    durationInMillis?: number;
    contentRating?: string;
    url?: string;
    isrc?: string;
    has4K?: boolean;
  };
  const artists = linkedArtists(resource, attrs.artistName);
  const albumResource = resource.relationships?.albums?.data?.[0];
  const songResource = resource.relationships?.songs?.data?.[0];
  return {
    providerId: resource.id,
    title: attrs.name || "Unknown Video",
    artist: artists[0],
    artists,
    duration: attrs.durationInMillis != null ? Math.round(attrs.durationInMillis / 1000) : null,
    releaseDate: attrs.releaseDate || null,
    cover: renderAppleArtworkOrigin(attrs.artwork, 1920, 1080),
    explicit: attrs.contentRating ? attrs.contentRating === "explicit" : null,
    url: attrs.url,
    isrc: attrs.isrc || null,
    // Catalog only exposes has4K; non-4K MVs stay unlabeled until file probe.
    quality: appleVideoQualityTag(attrs.has4K),
    albumId: albumResource?.id || null,
    relatedTrackId: songResource?.type === "songs" ? songResource.id : null,
    raw: resource,
  };
}

interface AppleDataResponse<A = Record<string, unknown>> {
  data?: AppleResource<A>[];
  next?: string;
}

function first<A>(response: AppleDataResponse<A>): AppleResource<A> | null {
  return response.data?.[0] ?? null;
}

export async function getAppleArtist(id: string, options: AppleMusicApiOptions = {}): Promise<ProviderArtist> {
  const sf = storefrontFor(options.token);
  const res = await appleMusicApiRequest<AppleDataResponse>(`/v1/catalog/${sf}/artists/${id}`, options);
  const resource = first(res);
  if (!resource) throw new Error(`Apple Music artist not found: ${id}`);
  return mapAppleArtist(resource);
}

export async function getAppleArtistAlbums(id: string, options: AppleMusicApiOptions = {}): Promise<ProviderAlbum[]> {
  const sf = storefrontFor(options.token);
  const albums = await appleMusicApiAllPages<AppleResource>(
    `/v1/catalog/${sf}/artists/${id}/albums?limit=100&extend=audioVariants&include=artists`,
    options,
  );
  return albums.map(mapAppleAlbum);
}

export async function getAppleArtistVideos(id: string, options: AppleMusicApiOptions = {}): Promise<ProviderVideo[]> {
  const sf = storefrontFor(options.token);
  const videos = await appleMusicApiAllPages<AppleResource>(
    `/v1/catalog/${sf}/artists/${id}/music-videos?limit=100&include=albums,songs,artists`,
    options,
  );
  return videos.map(mapAppleVideo);
}

export async function getAppleAlbum(id: string, options: AppleMusicApiOptions = {}): Promise<ProviderAlbum> {
  const sf = storefrontFor(options.token);
  const res = await appleMusicApiRequest<AppleDataResponse>(
    `/v1/catalog/${sf}/albums/${id}?extend=audioVariants,editorialVideo&include=artists`,
    options,
  );
  const resource = first(res);
  if (!resource) throw new Error(`Apple Music album not found: ${id}`);
  return mapAppleAlbum(resource);
}

export async function getAppleAlbumsByBarcode(barcodes: string[], options: AppleMusicApiOptions = {}): Promise<ProviderAlbum[]> {
  const albums: ProviderAlbum[] = [];
  for (let start = 0; start < barcodes.length; start += 25) {
    const res = await appleMusicApiRequest<AppleDataResponse>(
      `/v1/catalog/${storefrontFor(options.token)}/albums?filter%5Bupc%5D=${barcodes.slice(start, start + 25).join(",")}&extend=audioVariants,editorialVideo&include=artists`,
      options,
    );
    albums.push(...(res.data ?? []).map(mapAppleAlbum));
  }
  return albums;
}

export async function getAppleAlbumTracks(id: string, options: AppleMusicApiOptions = {}): Promise<ProviderTrack[]> {
  const sf = storefrontFor(options.token);
  const res = await appleMusicApiRequest<AppleDataResponse>(
    `/v1/catalog/${sf}/albums/${id}/tracks?extend=audioVariants&include=artists`,
    options,
  );
  return (res.data ?? []).map(mapAppleTrack);
}

export async function getAppleTrack(id: string, options: AppleMusicApiOptions = {}): Promise<ProviderTrack> {
  const sf = storefrontFor(options.token);
  const res = await appleMusicApiRequest<AppleDataResponse>(`/v1/catalog/${sf}/songs/${id}?extend=audioVariants&include=artists`, options);
  const resource = first(res);
  if (!resource) throw new Error(`Apple Music track not found: ${id}`);
  return mapAppleTrack(resource);
}

export async function getAppleVideo(id: string, options: AppleMusicApiOptions = {}): Promise<ProviderVideo> {
  const sf = storefrontFor(options.token);
  const res = await appleMusicApiRequest<AppleDataResponse>(
    `/v1/catalog/${sf}/music-videos/${id}?include=albums,songs,artists`,
    options,
  );
  const resource = first(res);
  if (!resource) throw new Error(`Apple Music video not found: ${id}`);
  const video = mapAppleVideo(resource);
  // List payloads only expose has4K; probe the preview HLS ladder for SD/HD/FHD.
  if (!video.quality) {
    const attrs = (resource.attributes ?? {}) as {
      has4K?: boolean;
      previews?: Array<{ url?: string; hlsUrl?: string }>;
    };
    video.quality = await appleVideoQualityFromAttributes(attrs, options);
  }
  return video;
}

function firstPreviewUrl(resource: AppleResource | null): { url: string; hlsUrl?: string } | null {
  const previews = (resource?.attributes as { previews?: Array<{ url?: string; hlsUrl?: string }> } | undefined)?.previews;
  const preview = Array.isArray(previews) ? previews.find((entry) => entry?.url || entry?.hlsUrl) : null;
  if (!preview) return null;
  return { url: String(preview.url || preview.hlsUrl || ""), hlsUrl: preview.hlsUrl ? String(preview.hlsUrl) : undefined };
}

/** 30-second catalog preview clip for a song (plain AAC m4a URL). */
export async function getAppleTrackPreviewUrl(id: string, options: AppleMusicApiOptions = {}): Promise<string | null> {
  const sf = storefrontFor(options.token);
  const res = await appleMusicApiRequest<AppleDataResponse>(`/v1/catalog/${sf}/songs/${id}`, options);
  const preview = firstPreviewUrl(first(res));
  return preview?.url || null;
}

/** Preview clip for a music video (progressive mp4 preferred; HLS fallback). */
export async function getAppleVideoPreviewUrl(id: string, options: AppleMusicApiOptions = {}): Promise<string | null> {
  const sf = storefrontFor(options.token);
  const res = await appleMusicApiRequest<AppleDataResponse>(`/v1/catalog/${sf}/music-videos/${id}`, options);
  const preview = firstPreviewUrl(first(res));
  // Prefer progressive mp4 when Apple exposes it — HLS music-video previews
  // often arrive without a usable audio track in browser players.
  return preview?.url || preview?.hlsUrl || null;
}

interface AppleSearchResponse {
  results?: {
    artists?: AppleDataResponse;
    albums?: AppleDataResponse;
    songs?: AppleDataResponse;
    "music-videos"?: AppleDataResponse;
  };
}

const SEARCH_TYPE_MAP: Record<string, string> = {
  artists: "artists",
  albums: "albums",
  tracks: "songs",
  videos: "music-videos",
};

export async function searchApple(
  query: string,
  types: string[],
  limit: number,
  options: AppleMusicApiOptions = {},
): Promise<ProviderSearchResults> {
  const sf = storefrontFor(options.token);
  const appleTypes = types.map((t) => SEARCH_TYPE_MAP[t]).filter(Boolean);
  const term = encodeURIComponent(query);
  const typesParam = appleTypes.length ? appleTypes.join(",") : "artists,albums,songs,music-videos";
  const res = await appleMusicApiRequest<AppleSearchResponse>(
    `/v1/catalog/${sf}/search?term=${term}&types=${typesParam}&limit=${limit}&extend=audioVariants`,
    options,
  );
  const results = res.results ?? {};
  return {
    artists: (results.artists?.data ?? []).map(mapAppleArtist),
    albums: (results.albums?.data ?? []).map(mapAppleAlbum),
    tracks: (results.songs?.data ?? []).map(mapAppleTrack),
    videos: (results["music-videos"]?.data ?? []).map(mapAppleVideo),
  };
}
