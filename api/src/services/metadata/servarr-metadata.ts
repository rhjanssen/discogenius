import { ARTIST_ALBUM_MBIDS_SQL } from "../music/artist-album-scope-sql.js";
import { createHash } from "node:crypto";
import { db, runGatedChunkedWrite, withSqliteWriteGate } from "../../database.js";
import { getConfigSection } from "../config/config.js";
import {
  RemoteOperationError,
  type RemoteOperationContext,
} from "../../utils/remote-operation-error.js";
import type { MusicBrainzReleaseGroupForMatching } from "./provider-release-group-matcher.js";
import { MediaCoverService } from "./media-cover-service.js";
import { MusicBrainzArtistCreditService } from "./musicbrainz-artist-credit-service.js";
import { getDiscogeniusUserAgent } from "../config/user-agent.js";
import pLimit from "p-limit";
import { parseRecordingIsrcs } from "../music/recording-coverage-units.js";
import { VARIOUS_ARTISTS_MBID } from "./various-artists.js";
import { moveEditionToAlbum } from "../catalog/catalog-edition-move.js";
import { isDeferredEditionWrite, reconcileRecordingRedirects } from "../catalog/catalog-recording-reconciliation.js";
import {reconcilePendingVideoMediaCoverFolders} from "./media-cover-video-relocation.js";
import { collectCatalogRedirects, followTrackRecordings, groupConnectedEditions, normalizeEditionTracks, prepareEditionTrackPositions, reconcileEditionTrackIdentities } from "../catalog/catalog-track-reconciliation.js";
import { CATALOG_DETAIL_BATCH_SIZE, type CatalogTrackArtistCredit } from "../catalog/catalog-provider.js";
import { selectRelationshipBundle, type RelationshipBundle } from "../catalog/relationship-credit-model.js";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";

/** Servarr metadata-server rating (≈ Lidarr's RatingResource). */
export interface ServarrMetadataRating {
  Count?: number;
  Value?: number;
  count?: number;
  value?: number;
}

export interface LidarrArtist {
  id: string;
  artistname: string;
  sortname: string;
  artistaliases?: string[];
  artistAliases?: string[];
  links?: Array<{ target?: string; url?: string; type?: string } | string>;
  disambiguation?: string;
  type?: string;
  images: Array<{ Url?: string; url?: string; CoverType?: string; coverType?: string; remoteUrl?: string }>;
  overview?: string;
  rating?: ServarrMetadataRating;
  Rating?: ServarrMetadataRating;
  Albums: LidarrAlbum[];
}

function catalogOverview(record: Record<string, unknown> | null | undefined): string | null {
  if (!record) return null;
  const text = String(record.overview ?? record.Overview ?? "").trim();
  return text || null;
}

export interface LidarrAlbum {
  Id: string;
  Title: string;
  Type?: string;
  SecondaryTypes?: string[];
  ReleaseDate?: string;
  Disambiguation?: string;
  Images?: Array<{ Url?: string; url?: string; CoverType?: string; coverType?: string; remoteUrl?: string }>;
  images?: Array<{ Url?: string; url?: string; CoverType?: string; coverType?: string; remoteUrl?: string }>;
  Releases?: any[];
  releases?: any[];
}

export interface LidarrReleaseGroupDetail {
  id: string;
  artistid?: string;
  artistId?: string;
  artists?: Array<{ id: string; artistname?: string }>;
  ArtistCredits?: CatalogTrackArtistCredit[];
  title: string;
  type?: string;
  secondarytypes?: string[];
  releasedate?: string;
  ReleaseDate?: string;
  disambiguation?: string;
  overview?: string | null;
  links?: Array<{ type?: string; target?: string; url?: string }>;
  genres?: string[];
  aliases?: string[];
  rating?: { Count?: number; Value?: number; count?: number; value?: number } | null;
  Images?: Array<{ Url?: string; url?: string; CoverType?: string; coverType?: string; remoteUrl?: string }>;
  images?: Array<{ Url?: string; url?: string; CoverType?: string; coverType?: string; remoteUrl?: string }>;
  Releases: LidarrRelease[];
}

export interface LidarrRelease {
  Id: string;
  Title: string;
  Status: string;
  Country: string[];
  Barcode?: string;
  barcode?: string;
  Label: string[];
  ArtistCredits?: CatalogTrackArtistCredit[];
  /**
   * Present only when the source payload carried the field. `null` or `[]`
   * clears the stored value. An omitted property leaves the stored value
   * (a WS payload without `asin` must not wipe a mirror import).
   */
  CatalogNumbers?: string[] | null;
  Asin?: string | null;
  Script?: string | null;
  Language?: string | null;
  Media: Array<{ Position: number; Format: string; Name: string }>;
  ReleaseDate: string;
  TrackCount: number;
  MediumCount?: number;
  MediaCount?: number;
  Disambiguation: string;
  ExternalUrls?: string[];
  Tracks: LidarrTrack[];
}

export interface LidarrTrack {
  Id: string;
  ArtistId?: string;
  RecordingId: string;
  /** Authoritative catalogue redirects, distinct from occurrence replacement. */
  OldIds?: string[];
  OldRecordingIds?: string[];
  ArtistCredits?: CatalogTrackArtistCredit[];
  RecordingArtistCredits?: CatalogTrackArtistCredit[];
  TrackName: string;
  TrackNumber: string;
  TrackPosition: number;
  MediumNumber: number;
  DurationMs: number;
  Isrcs?: string[];
  isrcs?: string[];
  /**
   * MusicBrainz's `recording.comment` — "live", "dolby atmos mix", "explicit".
   * Present in MB-local mode only; the Servarr Metadata Server does not expose
   * it, which is why the upsert below must never overwrite a stored value with
   * null.
   */
  RecordingDisambiguation?: string | null;
  /** True when the MusicBrainz recording is flagged as video. */
  IsVideo?: boolean;
}

export interface MediaCover {
  url: string;
  coverType: string;
  remoteUrl: string;
  extension?: string;
}

export interface ServarrMetadataServiceOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  sleep?: (delayMs: number) => Promise<void>;
  requestConcurrency?: number;
  maxAttempts?: number;
  requestTimeoutMs?: number;
}

const DEFAULT_SERVARR_REQUEST_CONCURRENCY = 2;
const DEFAULT_SERVARR_MAX_ATTEMPTS = 3;
const DEFAULT_SERVARR_REQUEST_TIMEOUT_MS = 12_000;
const MAX_SERVARR_RETRY_DELAY_MS = 30_000;
/** One slow album must not cost an artist with hundreds of them its refresh; more than this and the service is down. */
const MAX_UNANSWERED_ALBUMS = 5;

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(parsed)));
}

function retryAfterDelayMs(response: Response): number | null {
  const raw = response.headers?.get?.("retry-after")?.trim();
  if (!raw) return null;

  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_SERVARR_RETRY_DELAY_MS, Math.ceil(seconds * 1_000));
  }

  const date = Date.parse(raw);
  if (!Number.isFinite(date)) return null;
  return Math.min(MAX_SERVARR_RETRY_DELAY_MS, Math.max(0, date - Date.now()));
}

/** Host only — a base URL may carry a key in its query string. */
function safeHost(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).host || null;
  } catch {
    return null;
  }
}

function isRetryableServarrStatus(status: number): boolean {
  return status === 408
    || status === 425
    || status === 429
    || status === 500
    || status === 502
    || status === 503
    || status === 504;
}

class ServarrMetadataRequestError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs: number | null = null,
    options?: ErrorOptions,
    /**
     * The structured provenance behind `message`. Kept alongside the string so
     * a caller can read the host/status/phase rather than re-parsing prose —
     * flattening to `.message` was throwing that away.
     */
    readonly context?: RemoteOperationContext,
  ) {
    super(message, options);
    this.name = "ServarrMetadataRequestError";
  }
}

function isTemporaryFailure(error: unknown): boolean {
  return error instanceof ServarrMetadataRequestError && error.retryable;
}

/**
 * Cheap change-key over a remote metadata payload. Refresh compares this to the
 * stored `content_hash` to decide whether a row actually changed — Lidarr's
 * diff-reconcile (UpdateMany writes only changed rows). SHA-1 is plenty: this is
 * a change detector, not a security primitive, and it's the cheapest hash that
 * won't collide across a library's worth of payloads.
 */
export function computeContentHash(payload: unknown): string {
  return createHash("sha1").update(JSON.stringify(payload)).digest("hex");
}

/**
 * An album's editions with their tracks, its artist credits and its own details
 * apart: a new rating or web link comes by every few days, and must not cost a
 * comparison of every track.
 */
function albumContentHashes(detail: LidarrReleaseGroupDetail): { editions: string; credits: string; album: string } {
  const credits: unknown[] = [];
  const withoutCredits = (key: string, value: unknown) => {
    // The links of an edition are read when a service is matched, never stored.
    if (key === "ExternalUrls") return undefined;
    if (key !== "ArtistCredits" && key !== "RecordingArtistCredits") return value;
    credits.push(value);
    return undefined;
  };
  const hash = (value: unknown) => createHash("sha1").update(JSON.stringify(value, withoutCredits)).digest("hex");
  const { Releases: editions = [], ...album } = detail;
  return { editions: hash(editions), album: hash(album), credits: computeContentHash(credits) };
}

/**
 * Bind a release field that may be absent.
 * SQL NULL keeps the stored value. `''` clears it. A JSON array or text is the
 * new value. Callers pass the raw release object so a missing key stays NULL.
 */
export function carriedReleaseColumn(record: object, key: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return null;
  const raw = (record as Record<string, unknown>)[key];
  if (Array.isArray(raw)) {
    const values = raw.map((item) => String(item ?? "").trim()).filter(Boolean);
    return values.length > 0 ? JSON.stringify(values) : "";
  }
  if (raw == null) return "";
  const text = String(raw).trim();
  return text || "";
}

export function mapServarrMetadataImages(images?: any[] | null): MediaCover[] {
  if (!images || !Array.isArray(images)) {
    return [];
  }
  return images.map((img: any) => {
    const rawUrl = img.url || img.Url || img.remoteUrl || "";
    const coverType = img.coverType || img.CoverType || "unknown";

    let extension = "";
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl);
        const pathname = parsed.pathname;
        const lastDot = pathname.lastIndexOf(".");
        if (lastDot !== -1 && pathname.length - lastDot <= 5) {
          extension = pathname.slice(lastDot);
        }
      } catch {
        extension = "";
      }
    }

    const normalizedType = coverType.charAt(0).toUpperCase() + coverType.slice(1).toLowerCase();

    return {
      url: rawUrl,
      coverType: normalizedType,
      remoteUrl: rawUrl,
      ...(extension ? { extension } : {}),
    };
  });
}

/**
 * Collect external URLs from a curated `links` JSON column. The metadata-server
 * `links` array uses `{ type, target }` (target = the URL). This is the
 * matching-evidence reader for the curated columns, replacing the old recursive
 * walk over the raw `data` blob now that the blob is being retired.
 */
export function extractLinkUrls(linksJson?: string | null): string[] {
  if (!linksJson) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(linksJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const urls = new Set<string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    for (const value of Object.values(entry as Record<string, unknown>)) {
      if (typeof value === "string" && /^https?:\/\//i.test(value.trim())) {
        urls.add(value.trim());
      }
    }
  }
  return Array.from(urls);
}

export class ServarrMetadataService {
  private readonly baseUrl: string;
  private readonly fetchOverride?: typeof globalThis.fetch;
  private readonly sleep: (delayMs: number) => Promise<void>;
  private readonly requestLimit: ReturnType<typeof pLimit>;
  private readonly maxAttempts: number;
  private readonly requestTimeoutMs: number;

  constructor(options: ServarrMetadataServiceOptions = {}) {
    this.baseUrl = options.baseUrl ?? "https://api.lidarr.audio/api/v0.4";
    this.fetchOverride = options.fetch;
    this.sleep = options.sleep ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
    this.requestLimit = pLimit(boundedInteger(
      options.requestConcurrency ?? process.env.DISCOGENIUS_SERVARR_REQUEST_CONCURRENCY,
      DEFAULT_SERVARR_REQUEST_CONCURRENCY,
      1,
      4,
    ));
    this.maxAttempts = boundedInteger(
      options.maxAttempts ?? process.env.DISCOGENIUS_SERVARR_MAX_ATTEMPTS,
      DEFAULT_SERVARR_MAX_ATTEMPTS,
      1,
      5,
    );
    this.requestTimeoutMs = boundedInteger(
      options.requestTimeoutMs ?? process.env.DISCOGENIUS_SERVARR_REQUEST_TIMEOUT_MS,
      DEFAULT_SERVARR_REQUEST_TIMEOUT_MS,
      1_000,
      60_000,
    );
  }

  private normalizeSearchText(value: string): string {
    return value
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  private rankSearchArtist(query: string, artist: LidarrArtist): number {
    const normalizedQuery = this.normalizeSearchText(query);
    const normalizedName = this.normalizeSearchText(artist.artistname || "");
    const albumCount = Array.isArray(artist.Albums) ? artist.Albums.length : 0;
    let score = 0;

    if (normalizedName === normalizedQuery) {
      score += 10_000;
    } else if (normalizedName.startsWith(normalizedQuery)) {
      score += 5_000;
    } else if (normalizedName.includes(normalizedQuery)) {
      score += 1_000;
    }

    if (String(artist.type || "").toLowerCase() === "group") {
      score += 25;
    }

    return score + Math.min(albumCount, 500);
  }

  private async fetchJson<T>(path: string): Promise<T> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        const res = await this.requestLimit(() => (
          (this.fetchOverride ?? globalThis.fetch)(`${this.baseUrl}${path}`, {
            headers: {
              Accept: "application/json",
              "User-Agent": getDiscogeniusUserAgent("metadata service"),
            },
            signal: AbortSignal.timeout(this.requestTimeoutMs),
          })
        ));
        if (!res.ok) {
          // Carry the service, host and status so command history names the
          // dependency instead of reporting a bare status line.
          const context: RemoteOperationContext = {
            phase: "canonical.artist",
            service: "servarr-metadata",
            host: safeHost(this.baseUrl),
            method: "GET",
            status: res.status,
            retryable: isRetryableServarrStatus(res.status),
          };
          throw new ServarrMetadataRequestError(
            new RemoteOperationError(context, `${path} ${res.statusText}`.trim()).message,
            isRetryableServarrStatus(res.status),
            retryAfterDelayMs(res),
            undefined,
            context,
          );
        }

        try {
          return await res.json() as T;
        } catch (error) {
          throw new ServarrMetadataRequestError(
            `Servarr metadata API ${path} returned malformed JSON`,
            false,
            null,
            { cause: error },
          );
        }
      } catch (error) {
        lastError = error;
        const requestError = error instanceof ServarrMetadataRequestError
          ? error
          : new ServarrMetadataRequestError(
            `Servarr metadata API ${path} request failed: ${error instanceof Error ? error.message : String(error)}`,
            true,
            null,
            { cause: error },
          );
        if (!requestError.retryable || attempt >= this.maxAttempts) {
          throw requestError;
        }

        const delayMs = requestError.retryAfterMs
          ?? Math.min(MAX_SERVARR_RETRY_DELAY_MS, 500 * (2 ** (attempt - 1)));
        await this.sleep(delayMs);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`Servarr metadata API ${path} failed after ${this.maxAttempts} attempts`);
  }

  async getArtistInfo(mbid: string): Promise<LidarrArtist> {
    return this.fetchJson<LidarrArtist>(`/artist/${encodeURIComponent(mbid)}`);
  }


  async searchForNewArtist(query: string, limit = 20): Promise<LidarrArtist[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      return [];
    }

    const results = await this.fetchJson<LidarrArtist[]>(
      `/search?type=artist&query=${encodeURIComponent(trimmed)}`,
    );

    return results
      .filter((artist) => artist?.id && artist?.artistname)
      .sort((left, right) => this.rankSearchArtist(trimmed, right) - this.rankSearchArtist(trimmed, left))
      .slice(0, limit);
  }


  async searchForNewAlbum(query: string, limit = 20): Promise<LidarrReleaseGroupDetail[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      return [];
    }

    const results = await this.fetchJson<LidarrReleaseGroupDetail[]>(
      `/search?type=album&query=${encodeURIComponent(trimmed)}`,
    );
    return results.filter((album) => album?.id && album?.title).slice(0, limit);
  }

  async getAlbumInfo(releaseGroupMbid: string): Promise<LidarrReleaseGroupDetail> {
    return this.fetchJson<LidarrReleaseGroupDetail>(`/album/${encodeURIComponent(releaseGroupMbid)}`);
  }


  getArtistImageUrl(artist: LidarrArtist, preferredCoverType = "Poster"): string | null {
    return MediaCoverService.getArtistImageUrl(artist, preferredCoverType);
  }

  getAlbumImageUrl(album: LidarrAlbum, preferredCoverType = "Cover"): string | null {
    return MediaCoverService.getAlbumImageUrl(album, preferredCoverType);
  }

  getCachedReleaseGroupsForArtist(artistMbid: string): MusicBrainzReleaseGroupForMatching[] {
    const rows = db.prepare(`
      SELECT rg.mbid, rg.title, rg.primary_type, rg.secondary_types, rg.first_release_date, rg.disambiguation, rg.links
      FROM Albums rg
      WHERE rg.mbid IN (${ARTIST_ALBUM_MBIDS_SQL})
    `).all(artistMbid, 1, artistMbid) as Array<{
      mbid: string;
      title: string;
      primary_type: string | null;
      secondary_types: string | null;
      first_release_date: string | null;
      disambiguation: string | null;
      links: string | null;
    }>;

    // External-link matching evidence lives on the release GROUP (`links`), not
    // the release — sourced from the curated column, replacing the old
    // extractLinkUrls(Albums.links) reads the curated relation column instead
    // of walking the retired raw metadata blob.
    const externalUrlsByReleaseGroup = new Map<string, string[]>(
      rows.map((row) => [row.mbid, extractLinkUrls(row.links)]),
    );

    const releaseGroupMbids = JSON.stringify(rows.map((row) => row.mbid));
    // Few recordings have an ISRC, and an artist can have tens of thousands of
    // tracks: read only the small index of the ones that do.
    const isrcsByEdition = new Map<number, Set<string>>();
    for (const row of db.prepare(`
      SELECT DISTINCT edition.id, recording.isrcs
      FROM AlbumEditions edition
      JOIN Tracks track ON track.album_edition_id = edition.id
      JOIN Recordings recording INDEXED BY idx_recordings_isrcs
        ON recording.id = track.recording_id AND recording.isrcs IS NOT NULL AND recording.isrcs <> '[]'
      WHERE edition.release_group_mbid IN (SELECT value FROM json_each(?))
    `).iterate(releaseGroupMbids) as Iterable<{ id: number; isrcs: string }>) {
      const isrcs = isrcsByEdition.get(row.id) ?? new Set<string>();
      for (const isrc of parseRecordingIsrcs(row.isrcs)) isrcs.add(isrc);
      isrcsByEdition.set(row.id, isrcs);
    }

    const releasesByReleaseGroup = new Map<string, Array<NonNullable<MusicBrainzReleaseGroupForMatching["releases"]>[number]>>();
    for (const release of db.prepare(`
      SELECT id, mbid, release_group_mbid, title, disambiguation, barcode, date, track_count, media_count
      FROM AlbumEditions
      WHERE release_group_mbid IN (SELECT value FROM json_each(?))
    `).all(releaseGroupMbids) as Array<{
      id: number;
      mbid: string;
      release_group_mbid: string;
      title: string | null;
      disambiguation: string | null;
      barcode: string | null;
      date: string | null;
      track_count: number | null;
      media_count: number | null;
    }>) {
      const list = releasesByReleaseGroup.get(release.release_group_mbid) ?? [];
      list.push({
        mbid: release.mbid,
        title: release.title,
        disambiguation: release.disambiguation,
        barcode: release.barcode,
        date: release.date,
        trackCount: release.track_count,
        mediaCount: release.media_count,
        externalUrls: [...new Set(externalUrlsByReleaseGroup.get(release.release_group_mbid))],
        isrcs: [...(isrcsByEdition.get(release.id) ?? [])],
      });
      releasesByReleaseGroup.set(release.release_group_mbid, list);
    }

    return rows.map((row) => {
      let secondaryTypes: string[] = [];
      try {
        const parsed = JSON.parse(row.secondary_types || "[]");
        secondaryTypes = Array.isArray(parsed) ? parsed.map((type) => String(type)) : [];
      } catch {
        secondaryTypes = [];
      }

      return {
        mbid: row.mbid,
        title: row.title,
        primaryType: row.primary_type,
        secondaryTypes,
        firstReleaseDate: row.first_release_date,
        disambiguation: row.disambiguation,
        releases: releasesByReleaseGroup.get(row.mbid) || [],
      };
    });
  }

  async syncArtist(mbid: string): Promise<LidarrArtist> {
    const normalizedMbid = String(mbid || "").trim().toLowerCase();
    // Never mirror MusicBrainz's 280k+ Various Artists compilation catalogue
    // into SQLite; keep only the lightweight ArtistMetadata identity row.
    if (normalizedMbid === VARIOUS_ARTISTS_MBID) {
      await withSqliteWriteGate(() => {
        db.prepare(`
          INSERT INTO ArtistMetadata (mbid, name, sort_name, type, updated_at)
          VALUES (?, 'Various Artists', 'Various Artists', 'Other', CURRENT_TIMESTAMP)
          ON CONFLICT(mbid) DO UPDATE SET
            name = 'Various Artists',
            sort_name = COALESCE(ArtistMetadata.sort_name, 'Various Artists'),
            updated_at = CURRENT_TIMESTAMP
        `).run(normalizedMbid);
      }, "servarr:various-artists-stub");
      return {
        id: normalizedMbid,
        artistname: "Various Artists",
        sortname: "Various Artists",
        type: "Other",
        images: [],
        Albums: [],
      };
    }

    // Fetch via the ACTIVE catalog source (Servarr or MB-local Postgres). Both
    // return the same LidarrArtist DTO, so the write logic below is unchanged.
    // Dynamic import avoids the servarr↔catalog module cycle at init time.
    const { catalogProviderRegistry } = await import("../catalog/index.js");
    const artist = await catalogProviderRegistry.getActive().getArtist(mbid);

    // Diff-reconcile: if the remote payload is byte-for-byte what we last stored,
    // the artist row and every release-group row it owns are already current —
    // skip the whole write (artist + N album upserts) instead of rewriting rows
    // to identical values. This is the throughput fix for re-refreshes: an
    // unchanged artist costs one hash + two indexed reads, not hundreds of upserts.
    // Housekeeping removes the albums of an artist nobody follows and keeps the
    // artist, so the albums must still be there.
    const contentHash = computeContentHash(artist);
    const existing = db.prepare("SELECT name, content_hash FROM ArtistMetadata WHERE mbid = ?")
      .get(artist.id) as { name: string; content_hash: string | null } | undefined;
    const albumIds = [...new Set((artist.Albums ?? []).map(({ Id }) => Id).filter(Boolean))];
    if (
      existing?.content_hash === contentHash
      && db.prepare(`SELECT COUNT(*) FROM Albums WHERE mbid IN ${SQL_JSON_LIST}`).pluck().get(jsonList(albumIds)) === albumIds.length
    ) {
      return artist;
    }

    // Supplemental Servarr artist metadata: MB serves no artist art or overview,
    // so when the active source returned none, fetch Servarr purely as an
    // image + overview source (it aggregates fanart.tv /
    // TheAudioDB artist art). Never overrides MB identity (name/sort/type stay from
    // `artist`); failure-tolerant. Skipped in Servarr mode since `artist` already
    // carries images.
    let enrich: LidarrArtist = artist;
    if (!Array.isArray(artist.images) || artist.images.length === 0) {
      try {
        const supplemental = await this.getArtistInfo(mbid);
        if (supplemental) enrich = supplemental;
      } catch {
        // supplemental only — proceed without it
      }
    }

    const imagesList = mapServarrMetadataImages(enrich.images);
    const raw = enrich as Record<string, any>;

    // Serialize SQLite commits across concurrent RefreshArtist workers so
    // catalog fetches can overlap (local-MB) without write-lock storms.
    // Network artwork resolution stays outside the gate.
    await withSqliteWriteGate(() => {
      db.prepare(`
        INSERT INTO ArtistMetadata (
          mbid, name, sort_name, disambiguation, type, overview, status,
          images, links, genres, ratings, aliases, old_foreign_ids, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(mbid) DO UPDATE SET
          name = excluded.name,
          sort_name = excluded.sort_name,
          disambiguation = excluded.disambiguation,
          type = excluded.type,
          overview = COALESCE(NULLIF(TRIM(excluded.overview), ''), ArtistMetadata.overview),
          status = excluded.status,
          images = excluded.images,
          links = excluded.links,
          genres = excluded.genres,
          ratings = excluded.ratings,
          aliases = excluded.aliases,
          old_foreign_ids = excluded.old_foreign_ids,
          updated_at = CURRENT_TIMESTAMP
      `).run(
        artist.id,
        artist.artistname,
        artist.sortname,
        artist.disambiguation || null,
        artist.type || null,
        catalogOverview(raw) ?? catalogOverview(artist as unknown as Record<string, unknown>),
        raw.status ?? null,
        JSON.stringify(imagesList),
        JSON.stringify(raw.links ?? []),
        JSON.stringify(raw.genres ?? []),
        JSON.stringify(raw.rating ?? raw.Rating ?? null),
        JSON.stringify(raw.artistaliases ?? raw.aliases ?? []),
        JSON.stringify(raw.oldids ?? raw.oldIds ?? []),
      );
    }, "servarr:artist-metadata");
    if (existing?.name === artist.id) {
      await withSqliteWriteGate(
        () => MusicBrainzArtistCreditService.nameArtistCredits(artist.id),
        "credits:name-artist",
      );
    }

    // Prepare and diff all summary album rows outside the write gate so
    // unchanged albums acquire zero writer locks and cold HDD SELECTs never
    // stall concurrent writers.
    const preparedAlbums = (artist.Albums || [])
      .filter((album) => album.Id)
      .map((album) => {
        const rawAlbum = album as Record<string, any>;
        return {
          mbid: album.Id,
          title: album.Title,
          primaryType: album.Type || null,
          secondaryTypesJson: JSON.stringify(album.SecondaryTypes || []),
          releaseDate: album.ReleaseDate || null,
          disambiguation: album.Disambiguation || null,
          imagesJson: JSON.stringify(mapServarrMetadataImages(album.images || album.Images)),
          ratingsJson: JSON.stringify(rawAlbum.Rating ?? rawAlbum.rating ?? null),
          oldForeignIdsJson: JSON.stringify(rawAlbum.OldIds ?? rawAlbum.oldids ?? []),
        };
      });

    const albumMbids = preparedAlbums.map((album) => album.mbid);
    const storedAlbums = new Map<string, {
      mbid: string;
      artist_metadata_id: number | null;
      title: string;
      primary_type: string | null;
      secondary_types: string | null;
      first_release_date: string | null;
      disambiguation: string | null;
      ratings: string | null;
      old_foreign_ids: string | null;
    }>();
    const storedPrimaryScopes = new Set<string>();
    const albumsWithCredits = new Set<string>();
    if (albumMbids.length > 0) {
      const mbidJson = jsonList(albumMbids);
      const albumRows = db.prepare(`
        SELECT mbid, artist_metadata_id, title, primary_type, secondary_types,
               first_release_date, disambiguation, ratings, old_foreign_ids
        FROM Albums WHERE mbid IN ${SQL_JSON_LIST}
      `).all(mbidJson) as Array<{
        mbid: string;
        artist_metadata_id: number | null;
        title: string;
        primary_type: string | null;
        secondary_types: string | null;
        first_release_date: string | null;
        disambiguation: string | null;
        ratings: string | null;
        old_foreign_ids: string | null;
      }>;
      for (const row of albumRows) storedAlbums.set(row.mbid, row);

      for (const mbid of db.prepare(`
        SELECT release_group_mbid FROM ArtistReleaseGroups
        WHERE artist_mbid = ? AND relationship = 'primary'
          AND artist_metadata_id IS NOT NULL AND release_group_id IS NOT NULL
          AND release_group_mbid IN ${SQL_JSON_LIST}
      `).pluck().all(artist.id, mbidJson) as string[]) {
        storedPrimaryScopes.add(mbid);
      }

      for (const mbid of db.prepare(`
        SELECT DISTINCT album.mbid
        FROM Albums album
        JOIN ReleaseGroupArtistCredits credit ON credit.release_group_id = album.id
        WHERE album.mbid IN ${SQL_JSON_LIST}
      `).pluck().all(mbidJson) as string[]) {
        albumsWithCredits.add(mbid);
      }
    }

    const albumsToWrite = preparedAlbums.flatMap((album) => {
      const stored = storedAlbums.get(album.mbid);
      const needsAlbumWrite = !stored
        || stored.artist_metadata_id == null
        || stored.title !== album.title
        || (stored.primary_type ?? null) !== album.primaryType
        || (stored.secondary_types ?? null) !== album.secondaryTypesJson
        || (stored.first_release_date ?? null) !== album.releaseDate
        || (stored.disambiguation ?? null) !== album.disambiguation
        || (stored.ratings ?? null) !== album.ratingsJson
        || (stored.old_foreign_ids ?? null) !== album.oldForeignIdsJson;
      const needsScopeWrite = !storedPrimaryScopes.has(album.mbid);
      const needsCreditWrite = !albumsWithCredits.has(album.mbid);
      if (!needsAlbumWrite && !needsScopeWrite && !needsCreditWrite) return [];
      return [{ ...album, needsAlbumWrite, needsScopeWrite, needsCreditWrite }];
    });

    if (albumsToWrite.length > 0) {
      // The artist payload carries only summary album entries (no images, links,
      // genres, or full release detail). On conflict, update only the shallow
      // scalar fields it actually has and NEVER overwrite the detail-sourced
      // columns (images, links, genres, overview, content_hash) — those are
      // owned by syncReleaseGroup when it fetches the full release-group detail.
      const insertRg = db.prepare(`
        INSERT INTO Albums (mbid, artist_mbid, title, primary_type, secondary_types, first_release_date, disambiguation, images, ratings, old_foreign_ids, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(mbid) DO UPDATE SET
          title = excluded.title,
          primary_type = excluded.primary_type,
          secondary_types = excluded.secondary_types,
          first_release_date = excluded.first_release_date,
          disambiguation = excluded.disambiguation,
          ratings = excluded.ratings,
          old_foreign_ids = excluded.old_foreign_ids,
          updated_at = CURRENT_TIMESTAMP
      `);
      const scopeWriter = MusicBrainzArtistCreditService.preparePrimaryScopeWriter();

      // Chunk in 25-row transactions (also bounded by CHUNK_TIME_LIMIT_MS) and
      // yield between chunks so concurrent refresh workers interleave.
      await runGatedChunkedWrite(albumsToWrite, (album) => {
        if (album.needsAlbumWrite) {
          insertRg.run(
            album.mbid,
            artist.id,
            album.title,
            album.primaryType,
            album.secondaryTypesJson,
            album.releaseDate,
            album.disambiguation,
            album.imagesJson,
            album.ratingsJson,
            album.oldForeignIdsJson,
          );
        }
        if (album.needsScopeWrite) {
          scopeWriter.writeScope(album.mbid, artist.id);
        }
        if (album.needsCreditWrite) {
          scopeWriter.writePrimaryCredits(album.mbid, artist.id, artist.artistname);
        }
      }, 25, "servarr:artist-albums");
    }

    // Match Lidarr's refresh invariant: mark the parent current only after its
    // children have been processed successfully. If an album batch throws, the
    // previous hash remains and the next refresh retries the whole diff.
    await withSqliteWriteGate(() => {
      db.prepare(`
        UPDATE ArtistMetadata
        SET content_hash = ?, updated_at = CURRENT_TIMESTAMP
        WHERE mbid = ?
      `).run(contentHash, artist.id);
    }, "servarr:artist-content-hash");

    await MediaCoverService.resolveArtistArtwork({
      artistMbid: artist.id,
      servarrMetadataData: enrich,
      preferredCoverTypes: ["Poster", "Headshot"],
    });

    return artist;
  }

  async syncReleaseGroup(releaseGroupMbid: string, artistMbid: string): Promise<void> {
    const { catalogProviderRegistry } = await import("../catalog/index.js");
    const detail = await catalogProviderRegistry.getActive().getReleaseGroup(releaseGroupMbid);
    // reconcileReleaseGroupDetail takes the write gate itself, at the smallest
    // atomic boundary (header transaction, then per-chunk tracks).
    await this.reconcileReleaseGroupDetail(releaseGroupMbid, artistMbid, detail, await this.loadRelationshipCredits([detail]));
  }

  /**
   * Fetch and reconcile bounded catalogue batches. Keep edition/track payloads
   * out of memory after their batch and persist progress before the next fetch.
   */
  async syncArtistReleaseGroups(
    artistMbid: string,
    releaseGroupMbids: string[],
    onProgress?: (index: number, total: number) => void,
  ): Promise<void> {
    const mbids = Array.from(new Set(releaseGroupMbids.map((mbid) => String(mbid || "").trim()).filter(Boolean)));
    if (mbids.length === 0) {
      return;
    }
    const { catalogProviderRegistry } = await import("../catalog/index.js");
    const provider = catalogProviderRegistry.getActive();
    const unanswered: string[] = [];
    for (let offset = 0; offset < mbids.length; offset += CATALOG_DETAIL_BATCH_SIZE) {
      onProgress?.(offset + 1, mbids.length);
      const batch = mbids.slice(offset, offset + CATALOG_DETAIL_BATCH_SIZE);
      if (typeof provider.getReleaseGroupDetails === "function") {
        const details = await provider.getReleaseGroupDetails(batch);
        const credits = await this.loadRelationshipCredits(details.map((entry) => entry.detail));
        // Each release group is independently consistent, and reconcile takes the
        // gate itself per header transaction and per track chunk, so a prolific
        // artist's catalogue never serialises behind one long acquisition.
        for (const entry of details) {
          await this.reconcileReleaseGroupDetail(entry.releaseGroupMbid, artistMbid, entry.detail, credits);
        }
      } else {
        // Hosted Servarr exposes one album-detail endpoint per release group, as
        // Lidarr itself uses. Fetch a small bounded group concurrently, then
        // reconcile serially so network latency overlaps without multiplying
        // writers across RefreshArtist jobs.
        const limit = pLimit(4);
        const details = await Promise.all(batch.map((mbid) => limit(async () => ({
          mbid,
          detail: await provider.getReleaseGroup(mbid).catch((error: unknown) => {
            if (!isTemporaryFailure(error) || unanswered.length >= MAX_UNANSWERED_ALBUMS) throw error;
            unanswered.push(mbid);
            return null;
          }),
        }))));
        for (const entry of details) {
          if (entry.detail) await this.reconcileReleaseGroupDetail(entry.mbid, artistMbid, entry.detail, null);
        }
      }
    }

    const isStored = db.prepare("SELECT 1 FROM Albums WHERE mbid = ? AND content_hash IS NOT NULL");
    for (const mbid of unanswered) {
      try {
        await this.reconcileReleaseGroupDetail(mbid, artistMbid, await provider.getReleaseGroup(mbid), null);
      } catch (error) {
        if (!isTemporaryFailure(error) || !isStored.get(mbid)) throw error;
        console.warn(`[ServarrMetadata] No answer for album ${mbid}; it keeps what is stored until the next refresh`);
      }
    }
  }

  /**
   * Reconcile one release group's full detail into the catalog (RG + releases +
   * tracks + recordings). Shared by the single and bulk sync paths so the write
   * behaviour is identical regardless of how the detail was fetched.
   */
  private async reconcileReleaseGroupDetail(
    releaseGroupMbid: string,
    artistMbid: string,
    detail: LidarrReleaseGroupDetail,
    relationshipCredits: RelationshipBundle | null,
  ): Promise<void> {
    const ownerArtistMbid = String(detail.artistid || detail.artistId || artistMbid).trim();
    const ownerArtistName = detail.artists?.find((artist) => artist.id === ownerArtistMbid)?.artistname
      || detail.ArtistCredits?.find((credit) => credit.artistId === ownerArtistMbid)?.artistName;
    const releases = (detail.Releases || []).map(release => ({
      ...release, Tracks: normalizeEditionTracks(release.Id, release.Tracks),
    }));
    const allReleaseTracks = releases.flatMap((release) => release.Tracks);
    const allRecordingRedirects = collectCatalogRedirects(allReleaseTracks).recordings;
    const trackEditions = new Map<string, string>();
    for (const release of releases) for (const track of release.Tracks) {
      const previous = trackEditions.get(track.Id);
      if (previous && previous !== release.Id) throw new Error(`Catalog track ${track.Id} occurs on both editions ${previous} and ${release.Id}`);
      trackEditions.set(track.Id, release.Id);
    }

    // Diff-reconcile: skip rewriting an unchanged release group's entire
    // tracklist (a popular RG is many editions × many tracks → the dominant
    // write cost). Only skip when the remote payload is unchanged AND the
    // releases are actually present locally — so a hash match never suppresses
    // re-hydration of a release group whose child rows were pruned/never written.
    const hashes = albumContentHashes(detail);
    const contentHash = `${hashes.editions}:${hashes.credits}:${hashes.album}`;
    const existing = db.prepare(`
      SELECT
        rg.id,
        rg.content_hash AS contentHash,
        rg.relationship_credits_hash AS creditsHash,
        EXISTS(SELECT 1 FROM AlbumEditions ar WHERE ar.release_group_mbid = rg.mbid) AS hasReleases,
        EXISTS(SELECT 1 FROM ArtistMetadata owner WHERE owner.mbid = ? AND owner.name = owner.mbid) AS ownerUnnamed
      FROM Albums rg
      WHERE rg.mbid = ?
    `).get(ownerArtistMbid, releaseGroupMbid) as { id: number; contentHash?: string | null; creditsHash: string | null; hasReleases?: number; ownerUnnamed?: number } | undefined;
    const insertRg = db.prepare(`
      INSERT INTO Albums (
        mbid, artist_mbid, title, primary_type, secondary_types, first_release_date,
        disambiguation, overview, images, links, genres, ratings, aliases,
        old_foreign_ids, content_hash, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(mbid) DO UPDATE SET
        title = excluded.title,
        primary_type = excluded.primary_type,
        secondary_types = excluded.secondary_types,
        first_release_date = excluded.first_release_date,
        disambiguation = excluded.disambiguation,
        overview = COALESCE(NULLIF(TRIM(excluded.overview), ''), Albums.overview),
        images = excluded.images,
        links = excluded.links,
        genres = excluded.genres,
        ratings = excluded.ratings,
        aliases = excluded.aliases,
        old_foreign_ids = excluded.old_foreign_ids,
        content_hash = excluded.content_hash,
        updated_at = CURRENT_TIMESTAMP
    `);

    const albumImages = mapServarrMetadataImages(detail.images || detail.Images);
    const rawDetail = detail as Record<string, any>;
    const storeAlbum = (overview: string | null) => {
      MusicBrainzArtistCreditService.ensureArtist(ownerArtistMbid, ownerArtistName);
      insertRg.run(
        releaseGroupMbid,
        ownerArtistMbid,
        detail.title || "",
        detail.type || null,
        JSON.stringify(detail.secondarytypes || []),
        detail.releasedate || rawDetail.ReleaseDate || null,
        detail.disambiguation || null,
        overview,
        JSON.stringify(albumImages),
        JSON.stringify(detail.links ?? rawDetail.links ?? []),
        JSON.stringify(detail.genres ?? rawDetail.genres ?? []),
        JSON.stringify(detail.rating ?? rawDetail.rating ?? rawDetail.Rating ?? null),
        JSON.stringify(detail.aliases ?? rawDetail.aliases ?? []),
        JSON.stringify(rawDetail.oldids ?? rawDetail.oldIds ?? []),
        null, // Completion is committed only after every track chunk and credit succeeds.
      );
      MusicBrainzArtistCreditService.ensurePrimaryScope(releaseGroupMbid, ownerArtistMbid, ownerArtistName);
    };

    const [storedEditionsHash, storedCreditsHash, storedAlbumHash] = existing?.contentHash?.split(":") ?? [];
    if (existing && storedEditionsHash === hashes.editions && existing.hasReleases && !existing.ownerUnnamed) {
      // Older completion markers may precede an interrupted track chunk. Check
      // exact catalogue track identities, using the indexed edition boundary,
      // so a matching hash cannot suppress repair of absent/pruned children.
      const editionExists = db.prepare("SELECT 1 FROM AlbumEditions WHERE mbid = ? AND release_group_id = ?");
      const preloadedTracks = new Map<string, { id: number; recording_id: number | null }>();
      type StoredTrack = { id: number; mbid: string; release_mbid: string; recording_id: number | null; recording_mbid: string; medium_position: number; position: number };
      const storedByEdition = new Map<string, Map<string, StoredTrack>>();
      // By our own ids: the editions of an album and their tracks lie together
      // on disk, while each MBID is a seek of its own.
      for (const row of db.prepare(`
        SELECT id, mbid, release_mbid, recording_id, recording_mbid, medium_position, position
        FROM Tracks WHERE album_edition_id IN (SELECT id FROM AlbumEditions WHERE release_group_id = ?)
      `).iterate(existing.id) as Iterable<StoredTrack>) {
        preloadedTracks.set(row.mbid, { id: row.id, recording_id: row.recording_id });
        const stored = storedByEdition.get(row.release_mbid) ?? new Map<string, StoredTrack>();
        stored.set(row.mbid, row);
        storedByEdition.set(row.release_mbid, stored);
      }
      const complete = releases.every(release => {
        const stored = storedByEdition.get(release.Id);
        if (!stored) return release.Tracks.length === 0 && Boolean(editionExists.get(release.Id, existing.id));
        return stored.size === release.Tracks.length && release.Tracks.every(track => {
          const row = stored.get(track.Id);
          return row?.recording_mbid === track.RecordingId && row.medium_position === track.MediumNumber && row.position === track.TrackPosition;
        });
      });
      if (complete) {
        if (existing.contentHash !== contentHash) {
          if (storedAlbumHash !== hashes.album) {
            await withSqliteWriteGate(() => storeAlbum(catalogOverview(rawDetail)), "servarr:release-group");
          }
          if (storedCreditsHash !== hashes.credits) {
            await this.writeArtistCredits(releaseGroupMbid, detail, releases, preloadedTracks);
          }
          await withSqliteWriteGate(() => db.prepare("UPDATE Albums SET content_hash = ? WHERE mbid = ?")
            .run(contentHash, releaseGroupMbid), "servarr:release-group-credits-complete");
        }
        await this.refreshRelationshipCredits(releaseGroupMbid, releases, relationshipCredits, existing.creditsHash);
        return;
      }
    }

    const insertRelease = db.prepare(`
      INSERT INTO AlbumEditions (
        mbid, release_group_mbid, artist_mbid, title, status, country,
        date, barcode, disambiguation, media_count, track_count,
        label, media, old_foreign_ids, catalog_numbers, asin, script, language, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(mbid) DO UPDATE SET
        title = excluded.title,
        status = excluded.status,
        country = excluded.country,
        date = excluded.date,
        -- Servarr strips UPC; keep any barcode already filled (e.g. from MB-local).
        barcode = COALESCE(excluded.barcode, AlbumEditions.barcode),
        disambiguation = excluded.disambiguation,
        media_count = excluded.media_count,
        track_count = excluded.track_count,
        label = excluded.label,
        media = excluded.media,
        old_foreign_ids = excluded.old_foreign_ids,
        -- NULL in the INSERT means the payload did not carry the field (keep).
        -- '' means the payload carried it empty (MusicBrainz removed it).
        catalog_numbers = CASE
          WHEN excluded.catalog_numbers IS NULL THEN AlbumEditions.catalog_numbers
          WHEN excluded.catalog_numbers = '' THEN NULL
          ELSE excluded.catalog_numbers
        END,
        asin = CASE
          WHEN excluded.asin IS NULL THEN AlbumEditions.asin
          WHEN excluded.asin = '' THEN NULL
          ELSE excluded.asin
        END,
        script = CASE
          WHEN excluded.script IS NULL THEN AlbumEditions.script
          WHEN excluded.script = '' THEN NULL
          ELSE excluded.script
        END,
        language = CASE
          WHEN excluded.language IS NULL THEN AlbumEditions.language
          WHEN excluded.language = '' THEN NULL
          ELSE excluded.language
        END,
        updated_at = CURRENT_TIMESTAMP
      WHERE AlbumEditions.title IS NOT excluded.title
        OR AlbumEditions.status IS NOT excluded.status
        OR AlbumEditions.country IS NOT excluded.country
        OR AlbumEditions.date IS NOT excluded.date
        OR AlbumEditions.barcode IS NOT COALESCE(excluded.barcode, AlbumEditions.barcode)
        OR AlbumEditions.disambiguation IS NOT excluded.disambiguation
        OR AlbumEditions.media_count IS NOT excluded.media_count
        OR AlbumEditions.track_count IS NOT excluded.track_count
        OR AlbumEditions.label IS NOT excluded.label
        OR AlbumEditions.media IS NOT excluded.media
        OR AlbumEditions.old_foreign_ids IS NOT excluded.old_foreign_ids
        OR AlbumEditions.catalog_numbers IS NOT CASE
          WHEN excluded.catalog_numbers IS NULL THEN AlbumEditions.catalog_numbers
          WHEN excluded.catalog_numbers = '' THEN NULL
          ELSE excluded.catalog_numbers
        END
        OR AlbumEditions.asin IS NOT CASE
          WHEN excluded.asin IS NULL THEN AlbumEditions.asin
          WHEN excluded.asin = '' THEN NULL
          ELSE excluded.asin
        END
        OR AlbumEditions.script IS NOT CASE
          WHEN excluded.script IS NULL THEN AlbumEditions.script
          WHEN excluded.script = '' THEN NULL
          ELSE excluded.script
        END
        OR AlbumEditions.language IS NOT CASE
          WHEN excluded.language IS NULL THEN AlbumEditions.language
          WHEN excluded.language = '' THEN NULL
          ELSE excluded.language
        END
    `);

    const insertRecording = db.prepare(`
      INSERT INTO Recordings (mbid, title, length_ms, disambiguation, isrcs, is_video, artist_mbid, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(mbid) DO UPDATE SET
        title = excluded.title,
        length_ms = excluded.length_ms,
        -- Servarr omits the comment; a refresh in that mode must not erase what
        -- MB-local stored, exactly as with isrcs and barcode above.
        disambiguation = COALESCE(excluded.disambiguation, Recordings.disambiguation),
        isrcs = COALESCE(excluded.isrcs, Recordings.isrcs),
        is_video = CASE WHEN excluded.is_video = 1 THEN 1 ELSE Recordings.is_video END,
        artist_mbid = COALESCE(Recordings.artist_mbid, excluded.artist_mbid),
        updated_at = CURRENT_TIMESTAMP
      WHERE Recordings.title IS NOT excluded.title
        OR Recordings.length_ms IS NOT excluded.length_ms
        OR Recordings.disambiguation IS NOT COALESCE(excluded.disambiguation, Recordings.disambiguation)
        OR Recordings.isrcs IS NOT COALESCE(excluded.isrcs, Recordings.isrcs)
        OR (excluded.is_video = 1 AND Recordings.is_video IS NOT 1)
        OR (Recordings.artist_mbid IS NULL AND excluded.artist_mbid IS NOT NULL)
    `);

    const insertTrack = db.prepare(`
      INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(mbid) DO UPDATE SET
        release_mbid = excluded.release_mbid,
        medium_position = excluded.medium_position,
        position = excluded.position,
        recording_mbid = excluded.recording_mbid,
        number = excluded.number,
        title = excluded.title,
        length_ms = excluded.length_ms,
        updated_at = CURRENT_TIMESTAMP
      WHERE Tracks.release_mbid IS NOT excluded.release_mbid
        OR Tracks.medium_position IS NOT excluded.medium_position
        OR Tracks.position IS NOT excluded.position
        OR Tracks.recording_mbid IS NOT excluded.recording_mbid
        OR Tracks.number IS NOT excluded.number
        OR Tracks.title IS NOT excluded.title
        OR Tracks.length_ms IS NOT excluded.length_ms
    `);

    const followMatchRecordings = db.prepare(`
      UPDATE ProviderTrackMatches SET recording_id = track.recording_id, updated_at = CURRENT_TIMESTAMP
      FROM Tracks track
      WHERE track.release_mbid = ? AND ProviderTrackMatches.track_id = track.id
        AND ProviderTrackMatches.recording_id != track.recording_id
    `);

    let overview = catalogOverview(rawDetail);
    if (!overview && getConfigSection("catalog").source === "musicbrainz") {
      try {
        const supplemental = await this.getAlbumInfo(releaseGroupMbid);
        overview = catalogOverview(supplemental as unknown as Record<string, unknown>);
      } catch {
        // MusicBrainz has no album review; Servarr Wikipedia/AllMusic is hole-fill.
      }
    }

    const compareBinary = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    const resolveCarriedValue = (incoming: string | null, stored: string | null | undefined): string | null =>
      incoming === null ? (stored ?? null) : (incoming === "" ? null : incoming);

    // Pre-diff AlbumEditions outside the write gate so unchanged editions do
    // not touch cold AlbumEditions pages while holding release-group-header.
    type StoredEditionRow = {
      mbid: string;
      title: string | null;
      status: string | null;
      country: string | null;
      date: string | null;
      barcode: string | null;
      disambiguation: string | null;
      media_count: number | null;
      track_count: number | null;
      label: string | null;
      media: string | null;
      old_foreign_ids: string | null;
      catalog_numbers: string | null;
      asin: string | null;
      script: string | null;
      language: string | null;
      release_group_mbid: string;
    };
    const releaseMbids = Array.from(new Set(releases.map((release) => release.Id))).sort(compareBinary);
    const storedEditions = new Map<string, StoredEditionRow>();
    if (releaseMbids.length > 0) {
      const rows = db.prepare(`
        SELECT mbid, title, status, country, date, barcode, disambiguation,
          media_count, track_count, label, media, old_foreign_ids,
          catalog_numbers, asin, script, language, release_group_mbid
        FROM AlbumEditions WHERE mbid IN ${SQL_JSON_LIST}
      `).all(jsonList(releaseMbids)) as StoredEditionRow[];
      for (const row of rows) storedEditions.set(row.mbid, row);
    }
    const movedEditions = [...storedEditions.values()].filter((edition) => edition.release_group_mbid !== releaseGroupMbid);
    const editionsToWrite: Array<{
      id: string;
      title: string;
      status: string | null;
      country: string;
      date: string | null;
      barcode: string | null;
      disambiguation: string | null;
      mediaCount: number;
      trackCount: number;
      label: string;
      media: string;
      oldForeignIds: string;
      catalogNumbers: string | null;
      asin: string | null;
      script: string | null;
      language: string | null;
    }> = [];
    for (const release of releases) {
      const rawRelease = release as Record<string, any>;
      const title = release.Title;
      const status = release.Status || null;
      const country = JSON.stringify(release.Country || []);
      const date = release.ReleaseDate || null;
      const barcode = release.Barcode ?? rawRelease.barcode ?? null;
      const disambiguation = release.Disambiguation || null;
      const mediaCount = release.MediaCount ?? release.MediumCount ?? (release.Media || []).length;
      const trackCount = release.TrackCount ?? (release.Tracks || []).length;
      const label = JSON.stringify(release.Label ?? rawRelease.label ?? []);
      const media = JSON.stringify(release.Media ?? rawRelease.media ?? []);
      const oldForeignIds = JSON.stringify(rawRelease.OldIds ?? rawRelease.oldids ?? []);
      const catalogNumbers = carriedReleaseColumn(rawRelease, "CatalogNumbers");
      const asin = carriedReleaseColumn(rawRelease, "Asin");
      const script = carriedReleaseColumn(rawRelease, "Script");
      const language = carriedReleaseColumn(rawRelease, "Language");
      const stored = storedEditions.get(release.Id);
      const differs = !stored
        || (stored.title ?? null) !== (title ?? null)
        || (stored.status ?? null) !== status
        || (stored.country ?? null) !== country
        || (stored.date ?? null) !== date
        || (stored.barcode ?? null) !== (barcode ?? stored.barcode ?? null)
        || (stored.disambiguation ?? null) !== disambiguation
        || (stored.media_count ?? null) !== mediaCount
        || (stored.track_count ?? null) !== trackCount
        || (stored.label ?? null) !== label
        || (stored.media ?? null) !== media
        || (stored.old_foreign_ids ?? null) !== oldForeignIds
        || (stored.catalog_numbers ?? null) !== resolveCarriedValue(catalogNumbers, stored.catalog_numbers)
        || (stored.asin ?? null) !== resolveCarriedValue(asin, stored.asin)
        || (stored.script ?? null) !== resolveCarriedValue(script, stored.script)
        || (stored.language ?? null) !== resolveCarriedValue(language, stored.language);
      if (!differs) continue;
      editionsToWrite.push({
        id: release.Id,
        title,
        status,
        country,
        date,
        barcode,
        disambiguation,
        mediaCount,
        trackCount,
        label,
        media,
        oldForeignIds,
        catalogNumbers,
        asin,
        script,
        language,
      });
      storedEditions.set(release.Id, {
        mbid: release.Id,
        title,
        status,
        country,
        date,
        barcode: barcode ?? stored?.barcode ?? null,
        disambiguation,
        media_count: mediaCount,
        track_count: trackCount,
        label,
        media,
        old_foreign_ids: oldForeignIds,
        catalog_numbers: stored ? resolveCarriedValue(catalogNumbers, stored.catalog_numbers) : catalogNumbers,
        asin: stored ? resolveCarriedValue(asin, stored.asin) : asin,
        script: stored ? resolveCarriedValue(script, stored.script) : script,
        language: stored ? resolveCarriedValue(language, stored.language) : language,
        release_group_mbid: stored?.release_group_mbid ?? releaseGroupMbid,
      });
    }

    // Release group + its release rows are bounded and share one transaction —
    // the smallest atomic unit here, since a release row referencing an Albums
    // row that was never written is not a state any reader should observe.
    await withSqliteWriteGate(() => {
      db.transaction(() => {
        storeAlbum(overview);
        for (const edition of movedEditions) moveEditionToAlbum(db, edition.mbid, releaseGroupMbid, ownerArtistMbid);

        for (const edition of editionsToWrite) {
          insertRelease.run(
            edition.id,
            releaseGroupMbid,
            ownerArtistMbid,
            edition.title,
            edition.status,
            edition.country,
            edition.date,
            edition.barcode,
            edition.disambiguation,
            edition.mediaCount,
            edition.trackCount,
            edition.label,
            edition.media,
            edition.oldForeignIds,
            edition.catalogNumbers,
            edition.asin,
            edition.script,
            edition.language,
          );
        }
      })();
    }, "servarr:release-group-header");
    if (existing?.ownerUnnamed) {
      await withSqliteWriteGate(
        () => MusicBrainzArtistCreditService.nameArtistCredits(ownerArtistMbid),
        "credits:name-artist",
      );
    }

    // Cross-edition moves connect their source and destination into one atomic
    // unit. Unrelated editions still yield admission separately. Stage every
    // connected edition before writing, so exchanges never expose temporary slots.
    const retainedTrackIds = new Set(trackEditions.keys());
    const normalizeRecordingFacts = (track: LidarrTrack) => {
      const isrcs = Array.isArray(track.Isrcs)
        ? track.Isrcs
        : Array.isArray(track.isrcs)
          ? track.isrcs
          : [];
      const isrcJson = isrcs.length > 0 ? JSON.stringify(isrcs.map(String).filter(Boolean)) : null;
      const rawTrack = track as LidarrTrack & { isVideo?: boolean; video?: boolean };
      const isVideo = rawTrack.IsVideo === true || rawTrack.isVideo === true || rawTrack.video === true ? 1 : 0;
      const disambiguation = typeof track.RecordingDisambiguation === "string"
        && track.RecordingDisambiguation.trim() !== ""
        ? track.RecordingDisambiguation.trim()
        : null;
      return { isrcJson, isVideo, disambiguation, ownerArtist: ownerArtistMbid || null };
    };
    const insertCanonicalRecording = (track: LidarrTrack) => {
      const { isrcJson, isVideo, disambiguation, ownerArtist } = normalizeRecordingFacts(track);
      insertRecording.run(
        track.RecordingId,
        track.TrackName,
        track.DurationMs,
        disambiguation,
        isrcJson,
        isVideo,
        ownerArtist,
      );
    };
    const runInsertTrack = (release: LidarrRelease, track: LidarrTrack) => {
      insertTrack.run(
        track.Id,
        release.Id,
        track.RecordingId,
        track.MediumNumber,
        track.TrackPosition,
        track.TrackNumber,
        track.TrackName,
        track.DurationMs,
      );
    };
    // Read the recordings of the stored tracks by row id: they were written
    // together. By MBID each one is a disk seek of its own, so that is for the
    // new recordings. MusicBrainz names thousands of merged ids, nearly none of
    // them ours; one that is ours has a track on the album it came with, and is
    // merged with that album. Only a video can be stored without a track.
    type StoredRecordingRow = {
      mbid: string;
      title: string | null;
      length_ms: number | null;
      disambiguation: string | null;
      isrcs: string | null;
      is_video: number | null;
      artist_mbid: string | null;
    };
    const editionIds = new Map((db.prepare(`SELECT mbid, id FROM AlbumEditions WHERE mbid IN ${SQL_JSON_LIST}`)
      .all(jsonList(releaseMbids)) as Array<{ mbid: string; id: number }>).map((row) => [row.mbid, row.id]));
    const storedEditionIds = Array.from(editionIds.values());
    const allRecordingLookupMbids = Array.from(new Set(allReleaseTracks.flatMap((track) => [
      track.RecordingId,
      ...(normalizeRecordingFacts(track).isVideo ? track.OldRecordingIds ?? [] : []),
    ]))).sort(compareBinary);
    const storedRecordings = new Map<string, StoredRecordingRow>();
    if (allRecordingLookupMbids.length > 0) {
      const readRecordings = (where: string, values: Array<string | number>) => {
        const rows = db.prepare(`
          SELECT mbid, title, length_ms, disambiguation, isrcs, is_video, artist_mbid
          FROM Recordings WHERE ${where}
        `).all(jsonList(values)) as StoredRecordingRow[];
        for (const row of rows) storedRecordings.set(row.mbid, row);
      };
      readRecordings(
        `id IN (SELECT recording_id FROM Tracks WHERE album_edition_id IN ${SQL_JSON_LIST})`,
        storedEditionIds,
      );
      const others = allRecordingLookupMbids.filter((mbid) => !storedRecordings.has(mbid));
      if (others.length > 0) readRecordings(`mbid IN ${SQL_JSON_LIST}`, others);
    }
    const existingRedirectOldMbids = new Set<string>();
    for (const oldMbid of allRecordingRedirects.keys()) {
      if (storedRecordings.has(oldMbid)) existingRedirectOldMbids.add(oldMbid);
    }

    const editionGroups = groupConnectedEditions(releases, new Map(db.prepare(
      `SELECT mbid, release_mbid FROM Tracks WHERE album_edition_id IN ${SQL_JSON_LIST}`,
    ).raw().all(jsonList(storedEditionIds)) as Array<[string, string]>));
    // One connected edition group per transaction, same as chunk size 1.
    // A credit, relation, video-match, or audio/video identity collision rolls
    // that group back and leaves it for a later refresh. It must not fail the
    // artist, and it must not stamp the release group complete.
    let preservedIdentityConflict = false;
    const preloadedTrackRows = new Map<string, { id: number; recording_id: number | null }>();
    for (const editions of editionGroups) {
      const groupTracks = editions.flatMap((release) => release.Tracks);
      const releaseIds = editions.map((release) => release.Id);
      const groupEditionIds = releaseIds.map((mbid) => editionIds.get(mbid)).filter((id) => id !== undefined);
      const trackMbids = [...new Set(groupTracks.map((track) => track.Id))];

      // Diff recordings, tracks, redirects, and follow-ups outside the write
      // gate so cold HDD SELECTs do not stall concurrent writers.
      const recordingsToWrite: LidarrTrack[] = [];
      for (const track of groupTracks) {
        const facts = normalizeRecordingFacts(track);
        const stored = storedRecordings.get(track.RecordingId);
        const nextDisambiguation = facts.disambiguation ?? stored?.disambiguation ?? null;
        const nextIsrcs = facts.isrcJson ?? stored?.isrcs ?? null;
        const nextIsVideo = facts.isVideo === 1 ? 1 : (stored?.is_video ?? 0);
        const nextArtistMbid = stored?.artist_mbid ?? facts.ownerArtist;
        const differs = !stored
          || stored.title !== track.TrackName
          || (stored.length_ms ?? null) !== (track.DurationMs ?? null)
          || (stored.disambiguation ?? null) !== nextDisambiguation
          || (stored.isrcs ?? null) !== nextIsrcs
          || (facts.isVideo === 1 && stored.is_video !== 1)
          || (stored.artist_mbid == null && facts.ownerArtist != null);
        if (!differs) continue;
        recordingsToWrite.push(track);
        storedRecordings.set(track.RecordingId, {
          mbid: track.RecordingId,
          title: track.TrackName,
          length_ms: track.DurationMs ?? null,
          disambiguation: nextDisambiguation,
          isrcs: nextIsrcs,
          is_video: nextIsVideo,
          artist_mbid: nextArtistMbid,
        });
      }

      const groupRedirectOldMbids = new Set<string>();
      const groupRedirectTargetMbids = new Set<string>();
      if (existingRedirectOldMbids.size > 0) {
        for (const track of groupTracks) {
          const aliases = track.OldRecordingIds;
          if (!aliases) continue;
          for (const oldMbid of aliases) {
            if (!existingRedirectOldMbids.has(oldMbid)) continue;
            groupRedirectOldMbids.add(oldMbid);
            const target = allRecordingRedirects.get(oldMbid);
            if (target) groupRedirectTargetMbids.add(target);
          }
        }
      }
      const redirectsNeeded = groupRedirectOldMbids.size > 0;

      const storedTracksByMbid = new Map<string, {
        id: number;
        mbid: string;
        recording_id: number | null;
        release_mbid: string;
        recording_mbid: string;
        medium_position: number;
        position: number;
        number: string | null;
        title: string | null;
        length_ms: number | null;
      }>();
      const storedTracksByRelease = new Map<string, Array<{
        id: number;
        mbid: string;
        recording_id: number | null;
        release_mbid: string;
        recording_mbid: string;
        medium_position: number;
        position: number;
        number: string | null;
        title: string | null;
        length_ms: number | null;
      }>>();
      if (releaseIds.length > 0) {
        const rows = db.prepare(`
          SELECT id, mbid, recording_id, release_mbid, recording_mbid, medium_position, position, number, title, length_ms
          FROM Tracks WHERE album_edition_id IN ${SQL_JSON_LIST}
        `).all(jsonList(groupEditionIds)) as Array<{
          id: number;
          mbid: string;
          recording_id: number | null;
          release_mbid: string;
          recording_mbid: string;
          medium_position: number;
          position: number;
          number: string | null;
          title: string | null;
          length_ms: number | null;
        }>;
        for (const row of rows) {
          storedTracksByMbid.set(row.mbid, row);
          const list = storedTracksByRelease.get(row.release_mbid) ?? [];
          list.push(row);
          storedTracksByRelease.set(row.release_mbid, list);
        }
      }
      if (trackMbids.length > 0) {
        const missingMbids = trackMbids.filter((mbid) => !storedTracksByMbid.has(mbid));
        if (missingMbids.length > 0) {
          const rows = db.prepare(`
            SELECT id, mbid, recording_id, release_mbid, recording_mbid, medium_position, position, number, title, length_ms
            FROM Tracks WHERE mbid IN ${SQL_JSON_LIST}
          `).all(jsonList(missingMbids)) as Array<{
            id: number;
            mbid: string;
            recording_id: number | null;
            release_mbid: string;
            recording_mbid: string;
            medium_position: number;
            position: number;
            number: string | null;
            title: string | null;
            length_ms: number | null;
          }>;
          for (const row of rows) storedTracksByMbid.set(row.mbid, row);
        }
      }

      const editionsNeedingReconcile = new Set<string>();
      const editionsNeedingPositionPrep = new Set<string>();
      const releasesWithRecordingChange = new Set<string>();
      const tracksToWrite: Array<{ release: LidarrRelease; track: LidarrTrack }> = [];
      for (const release of editions) {
        const storedForRelease = storedTracksByRelease.get(release.Id) ?? [];
        const occupantBySlot = new Map(storedForRelease.map((row) => [`${row.medium_position}:${row.position}`, row] as const));
        if (storedForRelease.some((row) => !retainedTrackIds.has(row.mbid))) {
          editionsNeedingReconcile.add(release.Id);
          editionsNeedingPositionPrep.add(release.Id);
        }
        for (const track of release.Tracks) {
          const stored = storedTracksByMbid.get(track.Id);
          const occupant = occupantBySlot.get(`${track.MediumNumber}:${track.TrackPosition}`);
          if (
            (stored && (stored.release_mbid !== release.Id || stored.medium_position !== track.MediumNumber || stored.position !== track.TrackPosition))
            || (occupant && occupant.mbid !== track.Id)
          ) {
            editionsNeedingPositionPrep.add(release.Id);
          }
          if (stored && stored.recording_mbid !== track.RecordingId) {
            releasesWithRecordingChange.add(release.Id);
          }
          const differs = !stored
            || stored.release_mbid !== release.Id
            || stored.medium_position !== track.MediumNumber
            || stored.position !== track.TrackPosition
            || stored.recording_mbid !== track.RecordingId
            || (stored.number ?? null) !== (track.TrackNumber ?? null)
            || (stored.title ?? null) !== (track.TrackName ?? null)
            || (stored.length_ms ?? null) !== (track.DurationMs ?? null);
          if (differs) tracksToWrite.push({ release, track });
        }
      }

      const mismatchedFileReleases = releaseIds.length > 0
        ? new Set(db.prepare(`
            SELECT DISTINCT track.release_mbid
            FROM Tracks track
            JOIN TrackFiles file ON file.track_id = track.id
            WHERE track.album_edition_id IN ${SQL_JSON_LIST}
              AND file.file_type = 'track' AND track.recording_id != file.recording_id
          `).pluck().all(jsonList(groupEditionIds)) as string[])
        : new Set<string>();
      const mismatchedMatchReleases = releaseIds.length > 0
        ? new Set(db.prepare(`
            SELECT DISTINCT track.release_mbid
            FROM Tracks track
            JOIN ProviderTrackMatches match ON match.track_id = track.id
            WHERE track.album_edition_id IN ${SQL_JSON_LIST}
              AND match.recording_id != track.recording_id
          `).pluck().all(jsonList(groupEditionIds)) as string[])
        : new Set<string>();

      const deferredEditionMbids = releaseIds.length > 0
        ? (db.prepare(`
            SELECT mbid FROM AlbumEditions
            WHERE mbid IN ${SQL_JSON_LIST}
              AND (refresh_deferred_reason IS NOT NULL OR refresh_deferred_at IS NOT NULL)
          `).pluck().all(jsonList(releaseIds)) as string[])
        : [];
      const markEditionsDeferred = db.prepare(`
        UPDATE AlbumEditions
        SET refresh_deferred_reason = ?, refresh_deferred_at = COALESCE(refresh_deferred_at, CURRENT_TIMESTAMP)
        WHERE mbid IN ${SQL_JSON_LIST}
      `);
      const clearEditionsDeferred = db.prepare(`
        UPDATE AlbumEditions
        SET refresh_deferred_reason = NULL, refresh_deferred_at = NULL
        WHERE mbid IN ${SQL_JSON_LIST}
      `);

      const editionsNeedingRedirect = new Set<string>();
      if (redirectsNeeded) {
        for (const release of editions) {
          const incomingTouchesRedirect = release.Tracks.some((track) =>
            groupRedirectTargetMbids.has(track.RecordingId)
            || Boolean(track.OldRecordingIds?.some((oldMbid) => groupRedirectOldMbids.has(oldMbid))));
          const storedTouchesRedirect = (storedTracksByRelease.get(release.Id) ?? []).some((row) =>
            groupRedirectOldMbids.has(row.recording_mbid));
          if (incomingTouchesRedirect || storedTouchesRedirect) {
            editionsNeedingRedirect.add(release.Id);
          }
        }
      }

      const atomicEditionIds = new Set<string>([
        ...editionsNeedingRedirect,
        ...editionsNeedingReconcile,
        ...editionsNeedingPositionPrep,
        ...releasesWithRecordingChange,
      ]);
      const atomicEditions = editions.filter((release) => atomicEditionIds.has(release.Id));
      const cleanEditions = editions.filter((release) => !atomicEditionIds.has(release.Id));
      const atomicTracksToWrite = tracksToWrite.filter(({ release }) => atomicEditionIds.has(release.Id));
      const cleanTracksToWrite = tracksToWrite.filter(({ release }) => !atomicEditionIds.has(release.Id));
      const atomicDeferredEditionMbids = deferredEditionMbids.filter((mbid) => atomicEditionIds.has(mbid));
      const cleanDeferredEditionMbids = deferredEditionMbids.filter((mbid) => !atomicEditionIds.has(mbid));
      const hasFollowUpWork = mismatchedFileReleases.size > 0 || mismatchedMatchReleases.size > 0;

      if (atomicEditions.length === 0 && recordingsToWrite.length === 0 && cleanTracksToWrite.length === 0 && !hasFollowUpWork) {
        for (const [mbid, row] of storedTracksByMbid) {
          preloadedTrackRows.set(mbid, { id: row.id, recording_id: row.recording_id });
        }
        if (deferredEditionMbids.length > 0) {
          await withSqliteWriteGate(
            () => clearEditionsDeferred.run(jsonList(deferredEditionMbids)),
            "servarr:edition-deferred",
          );
        }
        continue;
      }

      // Pre-flush additive recording upserts in bounded chunk-25 gates before
      // any track writes or atomic redirect/position swap transaction.
      if (recordingsToWrite.length > 0) {
        await runGatedChunkedWrite(recordingsToWrite, (track) => insertCanonicalRecording(track), 25, "servarr:edition-tracks");
      }

      // Clean sibling editions need no redirect/reconcile/position-prep and
      // commit in bounded chunk-25 gates outside the atomic swap transaction.
      if (cleanTracksToWrite.length > 0) {
        await runGatedChunkedWrite(cleanTracksToWrite, ({ release, track }) => runInsertTrack(release, track), 25, "servarr:edition-tracks");
      }
      const cleanFollowUpReleases = cleanEditions
        .map((release) => release.Id)
        .filter((releaseId) => mismatchedFileReleases.has(releaseId) || mismatchedMatchReleases.has(releaseId));
      for (const releaseId of cleanFollowUpReleases) {
        await withSqliteWriteGate(() => {
          db.transaction(() => {
            if (mismatchedFileReleases.has(releaseId)) followTrackRecordings(db, "track.release_mbid", releaseId);
            if (mismatchedMatchReleases.has(releaseId)) followMatchRecordings.run(releaseId);
          })();
        }, "servarr:edition-tracks");
      }
      if (cleanDeferredEditionMbids.length > 0) {
        await withSqliteWriteGate(
          () => clearEditionsDeferred.run(jsonList(cleanDeferredEditionMbids)),
          "servarr:edition-deferred",
        );
      }

      if (atomicEditions.length === 0) {
        continue;
      }

      const atomicGroupTracks = atomicEditions.flatMap((release) => release.Tracks);
      let committedRedirects = false;
      try {
        await withSqliteWriteGate(() => {
          db.transaction(() => {
            if (redirectsNeeded) committedRedirects = reconcileRecordingRedirects(db, atomicGroupTracks) > 0;
            for (const release of atomicEditions) {
              if (editionsNeedingReconcile.has(release.Id)) {
                reconcileEditionTrackIdentities(db, release.Id, release.Tracks, retainedTrackIds);
              }
            }
            for (const release of atomicEditions) {
              if (editionsNeedingPositionPrep.has(release.Id)) {
                prepareEditionTrackPositions(db, release.Id, release.Tracks, retainedTrackIds);
              }
            }
            for (const { release, track } of atomicTracksToWrite) runInsertTrack(release, track);
            for (const release of atomicEditions) {
              const followFiles = editionsNeedingRedirect.has(release.Id)
                || editionsNeedingReconcile.has(release.Id)
                || editionsNeedingPositionPrep.has(release.Id)
                || releasesWithRecordingChange.has(release.Id)
                || mismatchedFileReleases.has(release.Id);
              const followMatches = editionsNeedingRedirect.has(release.Id)
                || editionsNeedingReconcile.has(release.Id)
                || editionsNeedingPositionPrep.has(release.Id)
                || releasesWithRecordingChange.has(release.Id)
                || mismatchedMatchReleases.has(release.Id);
              if (followFiles) followTrackRecordings(db, "track.release_mbid", release.Id);
              if (followMatches) followMatchRecordings.run(release.Id);
            }
            if (atomicDeferredEditionMbids.length > 0) {
              clearEditionsDeferred.run(jsonList(atomicDeferredEditionMbids));
            }
          })();
        }, "servarr:edition-tracks");
      } catch (error) {
        committedRedirects = false;
        if (!isDeferredEditionWrite(error)) throw error;
        preservedIdentityConflict = true;
        for (const release of atomicEditions) {
          for (const row of storedTracksByRelease.get(release.Id) ?? []) {
            preloadedTrackRows.set(row.mbid, { id: row.id, recording_id: row.recording_id });
          }
        }
        const reason = error instanceof Error ? error.message : String(error);
        const atomicIds = atomicEditions.map((release) => release.Id);
        console.warn(`[Catalog] Left ${releaseGroupMbid} editions ${atomicIds.join(",")} unchanged: ${reason}`);
        if (atomicIds.length > 0) {
          await withSqliteWriteGate(
            () => markEditionsDeferred.run(reason, jsonList(atomicIds)),
            "servarr:edition-deferred",
          );
        }
      }
      if (committedRedirects) {
        for (const track of atomicGroupTracks) {
          if (!track.OldRecordingIds) continue;
          for (const oldMbid of track.OldRecordingIds) {
            existingRedirectOldMbids.delete(oldMbid);
            storedRecordings.delete(oldMbid);
          }
        }
        try {
          await reconcilePendingVideoMediaCoverFolders();
        } catch (error) {
          console.warn("[Catalog] Failed to relocate merged video cover folders:", error instanceof Error ? error.message : error);
        }
      }
    }
    await this.writeArtistCredits(releaseGroupMbid, detail, releases, preloadedTrackRows);
    await withSqliteWriteGate(() => {
      db.transaction(() => {
        MusicBrainzArtistCreditService.materializeIntegerCreditsForReleaseGroup(releaseGroupMbid);
        if (!preservedIdentityConflict) {
          db.prepare("UPDATE Albums SET content_hash = ? WHERE mbid = ?").run(contentHash, releaseGroupMbid);
        }
      })();
    }, "servarr:release-group-complete");
    await this.refreshRelationshipCredits(releaseGroupMbid, releases, relationshipCredits, null);
  }

  /**
   * The published credits of an album, its editions, tracks and recordings. A
   * source without full credits still names each track's first artist
   * (`ArtistId`): a stored credit that begins with that artist is kept, since
   * it may be a fuller one.
   */
  private async writeArtistCredits(
    releaseGroupMbid: string,
    detail: LidarrReleaseGroupDetail,
    releases: LidarrRelease[],
    preloadedTrackRows?: ReadonlyMap<string, { id: number; recording_id: number | null }>,
  ): Promise<void> {
    // Prepare and diff all credit targets outside the write gate so unchanged
    // albums acquire zero writer locks and cold HDD SELECTs never stall peers.
    const albumCredits = detail.ArtistCredits ?? [];
    if (albumCredits.length > 0) {
      const storedAlbumCredits = db.prepare(`
        SELECT (
          SELECT json_group_array(json_array(artist.mbid, credit.credited_name, credit.join_phrase) ORDER BY credit.ordinal)
          FROM ReleaseGroupArtistCredits credit
          JOIN ArtistMetadata artist ON artist.id = credit.artist_id
          WHERE credit.release_group_id = Albums.id
        )
        FROM Albums WHERE mbid = ?
      `).pluck().get(releaseGroupMbid) as string | undefined;
      const incomingAlbumKey = JSON.stringify(albumCredits.map((credit) => [
        credit.artistId,
        credit.creditedName || credit.artistName,
        credit.joinPhrase,
      ]));
      if (storedAlbumCredits && storedAlbumCredits !== incomingAlbumKey) {
        await withSqliteWriteGate(
          () => MusicBrainzArtistCreditService.storeAlbumCredits(releaseGroupMbid, albumCredits),
          "servarr:release-group-credits",
        );
      }
    }

    const artistNames = new Map((detail.artists ?? []).map((artist) => [artist.id, artist.artistname]));
    const trackRowByMbid = new Map<string, { id: number; recording_id: number | null }>();
    const editionsNeedingTrackLoad = new Set<string>();
    const editionMbidSet = new Set<string>();
    for (const release of releases) {
      if (Array.isArray(release.ArtistCredits) && release.ArtistCredits.length > 0) {
        editionMbidSet.add(release.Id);
      }
      for (const track of release.Tracks) {
        const firstArtist = track.ArtistId ? artistNames.get(track.ArtistId) : undefined;
        const hasTrackCredits = Boolean(track.ArtistCredits?.length) || Boolean(firstArtist);
        const hasRecordingCredits = Boolean(track.RecordingArtistCredits?.length) || hasTrackCredits;
        if (!hasTrackCredits && !hasRecordingCredits) continue;
        const preloaded = preloadedTrackRows?.get(track.Id);
        if (preloaded) {
          trackRowByMbid.set(track.Id, preloaded);
        } else {
          editionMbidSet.add(release.Id);
          editionsNeedingTrackLoad.add(release.Id);
        }
      }
    }
    const editionIdByMbid = new Map<string, number>();
    if (editionMbidSet.size > 0) {
      const rows = db.prepare(`SELECT id, mbid FROM AlbumEditions WHERE mbid IN ${SQL_JSON_LIST}`)
        .all(jsonList(Array.from(editionMbidSet))) as Array<{ id: number; mbid: string }>;
      for (const row of rows) editionIdByMbid.set(row.mbid, row.id);
    }
    if (editionsNeedingTrackLoad.size > 0) {
      const editionIds = [...editionsNeedingTrackLoad]
        .map((mbid) => editionIdByMbid.get(mbid))
        .filter((id): id is number => id != null);
      if (editionIds.length > 0) {
        // Group reads by integer album_edition_id to avoid random UUID probes on Tracks.mbid.
        const rows = db.prepare(`SELECT id, mbid, recording_id FROM Tracks WHERE album_edition_id IN ${SQL_JSON_LIST}`)
          .all(jsonList(editionIds)) as Array<{ id: number; mbid: string; recording_id: number | null }>;
        for (const row of rows) trackRowByMbid.set(row.mbid, { id: row.id, recording_id: row.recording_id });
      }
    }

    type PendingCredit = { ownerId: number; credits: CatalogTrackArtistCredit[]; onlyFirstArtist: boolean };
    const editionTargets: PendingCredit[] = [];
    const trackTargets: PendingCredit[] = [];
    const recordingTargetsById = new Map<number, PendingCredit>();
    const artistMbids = new Set<string>();
    const collectArtistMbids = (credits: readonly CatalogTrackArtistCredit[]) => {
      for (const credit of credits) {
        const mbid = String(credit.artistId || "").trim();
        const canonicalName = String(credit.artistName || "").trim() || null;
        const creditedName = String(credit.creditedName || canonicalName || "").trim();
        if (mbid && (canonicalName || creditedName)) artistMbids.add(mbid);
      }
    };
    for (const release of releases) {
      if (Array.isArray(release.ArtistCredits) && release.ArtistCredits.length > 0) {
        const editionId = editionIdByMbid.get(release.Id);
        if (editionId != null) {
          editionTargets.push({ ownerId: editionId, credits: release.ArtistCredits, onlyFirstArtist: false });
          collectArtistMbids(release.ArtistCredits);
        }
      }
      for (const track of release.Tracks) {
        const firstArtist = track.ArtistId ? artistNames.get(track.ArtistId) : undefined;
        const onlyFirstArtist = !track.ArtistCredits?.length && Boolean(firstArtist);
        const trackCredits = onlyFirstArtist
          ? [{ artistId: track.ArtistId!, artistName: firstArtist!, artistSortName: null, creditedName: firstArtist!, joinPhrase: "" }]
          : track.ArtistCredits ?? [];
        const recordingCredits = track.RecordingArtistCredits?.length ? track.RecordingArtistCredits : trackCredits;
        if (!trackCredits.length && !recordingCredits.length) continue;
        const trackRow = trackRowByMbid.get(track.Id);
        if (!trackRow) continue;
        if (trackCredits.length) {
          trackTargets.push({ ownerId: trackRow.id, credits: trackCredits, onlyFirstArtist });
          collectArtistMbids(trackCredits);
        }
        if (trackRow.recording_id != null) {
          const prev = recordingTargetsById.get(trackRow.recording_id);
          if (!prev || prev.onlyFirstArtist || !onlyFirstArtist) {
            recordingTargetsById.set(trackRow.recording_id, { ownerId: trackRow.recording_id, credits: recordingCredits, onlyFirstArtist });
          }
          collectArtistMbids(recordingCredits);
        }
      }
    }
    const recordingTargets = [...recordingTargetsById.values()];
    if (editionTargets.length === 0 && trackTargets.length === 0 && recordingTargets.length === 0) return;

    const artistByMbid = new Map<string, { id: number; name: string | null; sort_name: string | null }>();
    const artistMbidList = [...artistMbids];
    if (artistMbidList.length > 0) {
      const rows = db.prepare(`SELECT id, mbid, name, sort_name FROM ArtistMetadata WHERE mbid IN ${SQL_JSON_LIST}`)
        .all(jsonList(artistMbidList)) as Array<{ id: number; mbid: string; name: string | null; sort_name: string | null }>;
      for (const row of rows) artistByMbid.set(row.mbid, { id: row.id, name: row.name, sort_name: row.sort_name });
    }

    const simulatedArtists = new Map<string, { id: number | null; name: string | null; sort_name: string | null }>();
    for (const [mbid, row] of artistByMbid) simulatedArtists.set(mbid, { ...row });
    type ArtistUpsert = { mbid: string; seedName: string; canonicalName: string | null; canonicalSort: string | null };
    const artistsToUpsert: ArtistUpsert[] = [];
    const inspectArtist = (credit: CatalogTrackArtistCredit) => {
      const mbid = String(credit.artistId || "").trim();
      const canonicalName = String(credit.artistName || "").trim() || null;
      const canonicalSort = String(credit.artistSortName || "").trim() || null;
      const creditedName = String(credit.creditedName || canonicalName || "").trim();
      if (!mbid || (!canonicalName && !creditedName)) return;
      const stored = simulatedArtists.get(mbid);
      const named = Boolean(stored?.name?.trim()) && stored?.name !== mbid;
      if (stored && named && (canonicalName ?? stored.name) === stored.name && (canonicalSort ?? stored.sort_name) === stored.sort_name) {
        return;
      }
      const seedName = canonicalName || creditedName;
      artistsToUpsert.push({ mbid, seedName, canonicalName, canonicalSort });
      const nextName = canonicalName != null
        ? canonicalName
        : (!stored || !named ? (seedName === mbid ? stored?.name ?? seedName : seedName) : stored.name);
      simulatedArtists.set(mbid, {
        id: stored?.id ?? null,
        name: nextName,
        sort_name: canonicalSort ?? stored?.sort_name ?? seedName,
      });
    };
    for (const target of [...editionTargets, ...trackTargets, ...recordingTargets]) {
      for (const credit of target.credits) inspectArtist(credit);
    }

    const loadStoredCreditMap = (
      table: "ReleaseArtistCredits" | "TrackArtistCredits" | "RecordingArtistCredits",
      ownerColumn: string,
      targets: readonly PendingCredit[],
    ): Map<number, unknown[][]> => {
      const map = new Map<number, unknown[][]>();
      if (targets.length === 0) return map;
      const ownerIds = [...new Set(targets.map((target) => target.ownerId))];
      const rows = db.prepare(`
        SELECT ${ownerColumn}, artist_id, ordinal, credited_name, join_phrase, role
        FROM ${table}
        WHERE ${ownerColumn} IN ${SQL_JSON_LIST}
        ORDER BY ${ownerColumn}, ordinal
      `).raw().all(jsonList(ownerIds)) as unknown[][];
      for (const row of rows) {
        const ownerId = Number(row[0]);
        const list = map.get(ownerId) ?? [];
        list.push(row.slice(1));
        map.set(ownerId, list);
      }
      return map;
    };

    const filterChangedTargets = (
      targets: readonly PendingCredit[],
      storedMap: ReadonlyMap<number, unknown[][]>,
    ): PendingCredit[] => targets.filter((target) => {
      const stored = storedMap.get(target.ownerId) ?? [];
      let missingArtist = false;
      const rows: unknown[][] = [];
      target.credits.forEach((credit, ordinal) => {
        const mbid = String(credit.artistId || "").trim();
        const canonicalName = String(credit.artistName || "").trim() || null;
        const creditedName = String(credit.creditedName || canonicalName || "").trim();
        if (!mbid || (!canonicalName && !creditedName)) return;
        const artist = artistByMbid.get(mbid);
        if (!artist) {
          missingArtist = true;
          return;
        }
        rows.push([artist.id, ordinal, String(credit.creditedName || credit.artistName).trim(), String(credit.joinPhrase ?? ""), null]);
      });
      if (missingArtist) return true;
      if (JSON.stringify(stored) === JSON.stringify(rows)) return false;
      if (target.onlyFirstArtist && stored.length > 0 && stored[0][0] === rows[0]?.[0]) return false;
      return true;
    });

    const storedEditionCredits = loadStoredCreditMap("ReleaseArtistCredits", "edition_id", editionTargets);
    const storedTrackCredits = loadStoredCreditMap("TrackArtistCredits", "track_id", trackTargets);
    const storedRecordingCredits = loadStoredCreditMap("RecordingArtistCredits", "recording_id", recordingTargets);
    const changedEditions = filterChangedTargets(editionTargets, storedEditionCredits);
    const changedTracks = filterChangedTargets(trackTargets, storedTrackCredits);
    const changedRecordings = filterChangedTargets(recordingTargets, storedRecordingCredits);

    if (artistsToUpsert.length === 0 && changedEditions.length === 0 && changedTracks.length === 0 && changedRecordings.length === 0) {
      return;
    }

    if (artistsToUpsert.length > 0) {
      const upsertCreditedArtist = db.prepare(`
        INSERT INTO ArtistMetadata (mbid, name, sort_name, updated_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(mbid) DO UPDATE SET
          name = CASE
            WHEN ? IS NOT NULL THEN ?
            WHEN ArtistMetadata.name IS NULL OR TRIM(ArtistMetadata.name) = '' OR ArtistMetadata.name = ArtistMetadata.mbid
              THEN CASE WHEN excluded.name = excluded.mbid THEN ArtistMetadata.name ELSE excluded.name END
            ELSE ArtistMetadata.name
          END,
          sort_name = COALESCE(?, ArtistMetadata.sort_name),
          updated_at = CURRENT_TIMESTAMP
      `);
      await runGatedChunkedWrite(artistsToUpsert, (artist) => {
        upsertCreditedArtist.run(
          artist.mbid,
          artist.seedName,
          artist.canonicalSort ?? artist.seedName,
          artist.canonicalName,
          artist.canonicalName,
          artist.canonicalSort,
        );
      }, 25, "servarr:release-group-credits");
      const missingMbids = [...new Set(artistsToUpsert.map((artist) => artist.mbid).filter((mbid) => !artistByMbid.has(mbid)))];
      if (missingMbids.length > 0) {
        const rows = db.prepare(`SELECT id, mbid, name, sort_name FROM ArtistMetadata WHERE mbid IN ${SQL_JSON_LIST}`)
          .all(jsonList(missingMbids)) as Array<{ id: number; mbid: string; name: string | null; sort_name: string | null }>;
        for (const row of rows) artistByMbid.set(row.mbid, { id: row.id, name: row.name, sort_name: row.sort_name });
      }
    }

    // Resolve final credit rows and enforce the onlyFirstArtist guard outside
    // the write gate so gated transactions execute pure DELETE + INSERT writes.
    type ResolvedCreditWrite = {
      ownerId: number;
      rows: Array<[number, number, string, string, null]>;
    };
    const resolveCreditWrites = (
      targets: readonly PendingCredit[],
      storedMap: ReadonlyMap<number, unknown[][]>,
    ): ResolvedCreditWrite[] => {
      const writes: ResolvedCreditWrite[] = [];
      for (const target of targets) {
        const rows: Array<[number, number, string, string, null]> = [];
        target.credits.forEach((credit, ordinal) => {
          const mbid = String(credit.artistId || "").trim();
          const canonicalName = String(credit.artistName || "").trim() || null;
          const creditedName = String(credit.creditedName || canonicalName || "").trim();
          if (!mbid || (!canonicalName && !creditedName)) return;
          const artist = artistByMbid.get(mbid);
          if (!artist) return;
          rows.push([
            artist.id,
            ordinal,
            String(credit.creditedName || credit.artistName).trim(),
            String(credit.joinPhrase ?? ""),
            null,
          ]);
        });
        const stored = storedMap.get(target.ownerId) ?? [];
        if (JSON.stringify(stored) === JSON.stringify(rows)) continue;
        if (target.onlyFirstArtist && rows.length > 0 && stored.length > 0 && stored[0][0] === rows[0][0]) {
          continue;
        }
        writes.push({ ownerId: target.ownerId, rows });
      }
      return writes;
    };

    const resolvedEditions = resolveCreditWrites(changedEditions, storedEditionCredits);
    const resolvedTracks = resolveCreditWrites(changedTracks, storedTrackCredits);
    const resolvedRecordings = resolveCreditWrites(changedRecordings, storedRecordingCredits);

    const creditWriter = (table: "ReleaseArtistCredits" | "TrackArtistCredits" | "RecordingArtistCredits", ownerColumn: string) => {
      const remove = db.prepare(`DELETE FROM ${table} WHERE ${ownerColumn} = ?`);
      const insert = db.prepare(`
        INSERT INTO ${table} (${ownerColumn}, artist_id, ordinal, credited_name, join_phrase, role)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      return (entry: ResolvedCreditWrite) => {
        remove.run(entry.ownerId);
        for (const row of entry.rows) insert.run(entry.ownerId, ...row);
      };
    };
    const writeEditionCredits = creditWriter("ReleaseArtistCredits", "edition_id");
    const writeTrackCredits = creditWriter("TrackArtistCredits", "track_id");
    const writeRecordingCredits = creditWriter("RecordingArtistCredits", "recording_id");

    const creditWrites: Array<() => void> = [
      ...resolvedEditions.map((entry) => () => writeEditionCredits(entry)),
      ...resolvedTracks.map((entry) => () => writeTrackCredits(entry)),
      ...resolvedRecordings.map((entry) => () => writeRecordingCredits(entry)),
    ];
    if (creditWrites.length > 0) {
      await runGatedChunkedWrite(creditWrites, (write) => write(), 25, "servarr:release-group-credits");
    }
  }

  /**
   * Mirror providers supply relationship credits. A WS provider does not, and
   * that absence must not delete credits already stored. A mirror error is
   * logged and skipped so one relationship read cannot fail the artist.
   */
  private async loadRelationshipCredits(details: LidarrReleaseGroupDetail[]): Promise<RelationshipBundle | null> {
    const { catalogProviderRegistry } = await import("../catalog/index.js");
    const provider = catalogProviderRegistry.getActive();
    const editions = details.flatMap((detail) => detail.Releases ?? []);
    if (editions.length === 0 || typeof provider.getRelationshipBundle !== "function") return null;
    try {
      return await provider.getRelationshipBundle(
        editions.flatMap((edition) => (edition.Tracks ?? []).map((track) => track.RecordingId)),
        editions.map((edition) => edition.Id),
      );
    } catch (error) {
      console.warn(`[Catalog] Relationship credits were not read: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  /** `appliedHash` names the credits already stored for an unchanged tracklist. */
  private async refreshRelationshipCredits(
    releaseGroupMbid: string,
    editions: Array<{ Id: string; Tracks: Array<{ RecordingId: string }> }>,
    supplied: RelationshipBundle | null,
    appliedHash: string | null,
  ): Promise<void> {
    if (!supplied || editions.length === 0) return;
    try {
      const bundle = selectRelationshipBundle(
        supplied,
        editions.flatMap((edition) => edition.Tracks.map((track) => track.RecordingId)),
        editions.map((edition) => edition.Id),
      );
      const hash = computeContentHash(bundle);
      if (hash === appliedHash) return;
      const { applyRelationshipRefreshAsync } = await import("./relationship-credit-store.js");
      await applyRelationshipRefreshAsync(bundle);
      await withSqliteWriteGate(() => db.prepare("UPDATE Albums SET relationship_credits_hash = ? WHERE mbid = ?")
        .run(hash, releaseGroupMbid), "servarr:relationship-credits");
    } catch (error) {
      console.warn(`[Catalog] Relationship credits were not refreshed: ${error instanceof Error ? error.message : error}`);
    }
  }
}

export const servarrMetadata = new ServarrMetadataService();
