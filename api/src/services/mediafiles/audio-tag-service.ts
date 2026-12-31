import { createHash } from "node:crypto";
import {
  getArtistNameTranslationOptions,
  translateStoredArtistName,
  type ArtistNameTranslationOptions,
} from "../metadata/artist-locale-names.js";
export { getArtistNameTranslationOptions };
import fs from "fs";
import { nativeMediaTagKeys, releaseTypeTokens } from "./media-tag-io.js";
import { withMediaFileLock } from "./media-file-lock.js";
import { parseRecordingIsrcs } from "../music/recording-coverage-units.js";
import path from "node:path";
import type * as mm from "music-metadata";
import { readMediaMetadata } from "./media-metadata.js";
import pLimit from "p-limit";
import { mapStagedFiles } from "./file-pass-pool.js";
import { db, runGatedChunkedWrite, withSqliteWriteGate } from "../../database.js";
import {
  type MetadataConfig,
  type QualityConfig,
  type WriteAudioTagsPolicy,
  getConfigSection,
} from "../config/config.js";
import { embedAudioCover, compareEmbeddedAudioCover, EMBEDDED_AUDIO_COVER_PROFILE, prepareEmbeddedAudioCover, type CoverImageInfo, type EmbeddedCoverComparison, writeMetadataWithCover, removeAllTags } from "./audioUtils.js";
import { resolveUsableAlbumCover } from "./album-cover-repair.js";
import { metadataWriteFailureKind } from "./tag-write-failure.js";
import { resolveStoredLibraryPath } from "./library-paths.js";
import { comparablePathColumnSql, directorySqlPrefixBounds } from "./path-utils.js";
import type { ResolvedLyrics } from "../extras/lyrics/lyric-service.js";
import { cleanProviderText } from "./metadata-files.js";
import { resolveFileLyrics } from "../extras/lyrics/lyrics-resolver.js";
import { classifyLyricsForSidecar, isSynchronizedLyricContent } from "../extras/lyrics/lyric-sidecar.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import { TAG_STANDARD_ID, resolveAlbumArtistMode, type AlbumArtistMode } from "./album-artist-mode.js";
import { CREDIT_TAG_KEYS, relationshipCreditRemovalTags, relationshipManagedTags } from "./relationship-credit-tags.js";
import { currentDiskAdmissionCommandId, withAlbumFolder, withHddIoPermit, type DiskAdmissionMeta } from "../commands/disk-admission.js";
import type { RecordingWorkLink, RelationshipCredit } from "../catalog/relationship-credit-model.js";
import { loadCreditSnapshot } from "../metadata/relationship-credit-store.js";
import { MusicBrainzArtistCreditService, type CanonicalArtistCreditPart } from "../metadata/musicbrainz-artist-credit-service.js";
import { VARIOUS_ARTISTS_MBID } from "../metadata/various-artists.js";
import { parseJsonStringList } from "../../utils/json.js";

export type ManagedTag = {
  key: string;
  label: string;
  ffmpegKey: string;
  targetValue: string;
  aliases?: string[];
  writeAliases?: string[];
};

/** Drop LRC timestamps and [ar:]-style metadata. The synced text stays in the .lrc sidecar. */
function plainLyricsText(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => line
      .replace(/^\s*(?:\[\d{1,3}:[0-5]\d(?:[.:]\d{1,3})?\])+\s*/u, "")
      .replace(/^\s*\[[a-z]{2,}:[^\]]*\]\s*/iu, ""))
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();
}

export function selectEmbeddedLyricsText(lyrics: { subtitles?: string | null; text?: string | null } | null | undefined): string {
  const classified = classifyLyricsForSidecar(lyrics);
  if (!classified) return "";
  if (!classified.synchronized) return classified.text || classified.content;
  if (classified.text && !isSynchronizedLyricContent(classified.text)) return classified.text;
  return plainLyricsText(classified.subtitles || classified.content);
}

export function buildEmbeddedLyricsManagedTag(
  lyrics: { subtitles?: string | null; text?: string | null } | null | undefined,
): ManagedTag | null {
  const targetValue = selectEmbeddedLyricsText(lyrics);
  return targetValue ? {
    key: "lyrics",
    label: "Lyrics",
    ffmpegKey: "lyrics-eng",
    targetValue,
    aliases: ["lyrics", "LYRICS", "unsyncedlyrics", "©lyr", "USLT"],
  } : null;
}

export function buildFullTitle(title: string | null | undefined, version: string | null | undefined): string {
  const baseTitle = String(title || "").trim() || "Unknown Track";
  const normalizedVersion = String(version || "").trim();

  if (!normalizedVersion) {
    return baseTitle;
  }

  return baseTitle.toLowerCase().includes(normalizedVersion.toLowerCase())
    ? baseTitle
    : `${baseTitle} (${normalizedVersion})`;
}

export function formatPosition(no: number | null | undefined, of: number | null | undefined): string | null {
  const position = Number(no || 0);
  const total = Number(of || 0);

  if (position <= 0 && total <= 0) {
    return null;
  }

  if (total > 0) {
    return `${Math.max(position, 0)}/${total}`;
  }

  return String(position);
}

export function formatPositiveNumber(value: number | null | undefined): string | null {
  const numeric = Number(value || 0);
  return numeric > 0 ? String(numeric) : null;
}

export function formatReplayGain(value: number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return null;
  }
  // Skip placeholder zeros providers emit when they have no real ReplayGain.
  if (Math.abs(numeric) < 0.0005) {
    return null;
  }

  const prefix = numeric >= 0 ? "+" : "";
  return `${prefix}${numeric.toFixed(2)} dB`;
}

export function formatReplayPeak(value: number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return null;
  }
  // Skip unset placeholders (0.0 / 1.0) that are not real measured peaks.
  if (numeric <= 0 || Math.abs(numeric - 1) < 0.0000005) {
    return null;
  }

  return numeric.toFixed(6);
}

type RetagTrackRow = {
  id: number;
  artist_id: number;
  album_id: number | null;
  media_id: number | null;
  file_path: string;
  relative_path: string | null;
  library_root: string | null;
  extension: string;
  file_quality: string | null;
  file_codec: string | null;
  file_channels: number | null;
  file_provider: string | null;
  file_provider_entity_type: string | null;
  file_provider_id: string | null;
  file_fingerprint: string | null;
  file_acoustid_id: string | null;
  file_fingerprint_duration: number | null;
  primary_artist_name: string;
  media_title: string;
  media_version: string | null;
  media_duration: number | null;
  media_release_date: string | null;
  media_track_number: number | null;
  media_volume_number: number | null;
  media_isrc: string | null;
  media_copyright: string | null;
  media_replay_gain: number | null;
  media_peak: number | null;
  file_replaygain_track_gain: number | null;
  file_replaygain_track_peak: number | null;
  file_replaygain_album_gain: number | null;
  file_replaygain_album_peak: number | null;
  media_musical_key: string | null;
  album_title: string | null;
  album_version: string | null;
  album_release_date: string | null;
  album_num_volumes: number | null;
  album_upc: string | null;
  album_genres: string | null;
  album_original_date: string | null;
  media_format: string | null;
  album_label: string | null;
  album_catalog_numbers: string | null;
  album_asin: string | null;
  album_script: string | null;
  album_language: string | null;
  disc_subtitle: string | null;
  cover_hashes: string | null;
  album_review_text: string | null;
  media_credits: string | null;
  media_mbid: string | null;
  media_acoustid_id: string | null;
  media_acoustid_fingerprint: string | null;
  media_fingerprint_duration: number | null;
  media_explicit: number | null;
  album_mbid: string | null;
  album_mb_release_group_id: string | null;
  canonical_release_group_mbid: string | null;
  album_provider_id: string | null;
  artist_mbid: string | null;
  release_status: string | null;
  release_country: string | null;
  release_primary_type: string | null;
  release_secondary_types: string | null;
  library_slot: string | null;
  canonical_release_mbid: string | null;
  canonical_track_mbid: string | null;
  canonical_recording_mbid: string | null;
  canonical_track_row_id?: number | null;
  canonical_recording_row_id?: number | null;
  canonical_track_credits?: CanonicalArtistCreditPart[];
  canonical_recording_credits?: CanonicalArtistCreditPart[];
  fallback_artist_identities?: Map<string, { name: string; sortName: string | null }>;
  recording_artist_credit: string | null;
  recording_data: string | null;
  /** True after a mirror refresh has stored this recording's relationship credits. */
  relationship_credits_known?: boolean;
  relationship_credits?: RelationshipCredit[];
  recording_works?: RecordingWorkLink[];
  file_hash: string | null;
  managed_tag_fingerprint: string | null;
  file_size: number | null;
  file_modified_at: string | null;
};

export type RetagDifference = {
  field: string;
  oldValue: string | null;
  newValue: string | null;
};

export type RetagPreviewItem = {
  id: number;
  artistId: number;
  albumId: number | null;
  mediaId: number | null;
  path: string;
  missing: boolean;
  changes: RetagDifference[];
  error?: string;
};

export type RetagFileFact = {
  id: number;
  size: number;
  modifiedAt: string;
  fingerprint: string | null;
};

export type StagedAudioTagInput = {
  stagedPath: string;
  destPath: string;
  libraryRoot: string;
  artistMetadataId: number;
  artistMbid?: string | null;
  releaseGroupMbid?: string | null;
  releaseMbid?: string | null;
  trackMbid?: string | null;
  recordingMbid?: string | null;
  provider?: string | null;
  providerEntityType?: string | null;
  providerId?: string | null;
  librarySlot?: string | null;
  quality?: string | null;
  codec?: string | null;
  channels?: number | null;
  replayGain?: {
    trackGain: number;
    trackPeak: number;
    albumGain: number;
    albumPeak: number;
  } | null;
  coverPath?: string | null;
};

export type StagedAudioTagResult = {
  stagedPath: string;
  managedTagFingerprint: string | null;
  retagged: boolean;
  skipped: boolean;
  error?: string;
};

export type RetagApplyResult = {
  retagged: number;
  skipped: number;
  missing: number;
  errors: Array<{ id: number; error: string }>;
  /** Album-level cover repairs and tag read-back notices. Omitted when empty so
   * existing result equality checks stay stable. Not file errors. */
  warnings?: string[];
  /** Set when persistence is deferred to the album settle write. */
  fileFacts?: RetagFileFact[];
};

type RetagApplyOptions = {
  /** Owned by a bounded retag session; the session disposes its temporary art. */
  embeddedCoverContext?: EmbeddedCoverContext;
  /** Lyrics the import already resolved. Without them the sidecar and the file's own tag count; writing tags asks no service. */
  lyricsByFileId?: Map<number, ResolvedLyrics | null>;
  /** Reports per-file progress (completed, total) so a command can show "x/y files". */
  onProgress?: (completed: number, total: number) => void;
  /** The caller already synced the MusicBrainz track credits of these files (retag does it per album). */
  trackCreditsSynced?: boolean;
  /** Fires before each file so a long synchronous save still counts as liveness. */
  onFileStart?: (index: number, total: number) => void;
  /** The album settle writes file size and the managed-tag fingerprint. */
  deferPersistence?: boolean;
  /**
   * Write and remove only these managed tag keys; no cover, and lyrics only
   * when the set holds "lyrics". The
   * managed-tag stamp is kept, because the rest of the file was not checked.
   * Lets a background pass add ReplayGain without applying the full tag
   * policy to existing files.
   */
  onlyTagKeys?: ReadonlySet<string>;
};

export type RetagScopeOptions = {
  artistId?: string;
  artistIds?: string[];
  albumId?: string;
  editionId?: string | number;
  releaseMbid?: string;
  onProgress?: (completed: number, total: number) => void;
};

type RetagEvaluationOptions = {
  /** Verify the catalogue snapshot written, even if hydration changes track
   * counts while native I/O is awaiting completion. */
  desiredTags?: ManagedTag[];
  removals?: ManagedTag[];
  /** Shared across a batch so an album's cover is resolved/rendered only once. */
  embeddedCoverContext?: EmbeddedCoverContext;
  /** Leave the embedded cover out of the comparison. */
  skipCover?: boolean;
};

/**
 * Skip embedding only when the currently-embedded cover already IS the album's
 * cover (byte-identical to the resolved target). Otherwise overrule it — Lidarr
 * policy: replace a wrong embedded cover whether it is larger OR smaller (in both
 * filesize and resolution) than the album's canonical cover. There is no
 * "downgrade" guard: a larger-but-wrong cover (e.g. a 3000px image from a hybrid
 * track) must still be overruled with the correct capped album cover.
 */
function shouldSkipCoverEmbed(comparison: EmbeddedCoverComparison): boolean {
  return comparison.matches;
}

/** "1200×1200 · 312 KB" — resolution (dot) size, à la Lidarr's cover diff. */
function formatCoverInfo(info: CoverImageInfo | null): string {
  if (!info) return "None";
  const dimensions = info.width && info.height ? `${info.width}×${info.height}` : "Image";
  return `${dimensions} · ${formatCoverBytes(info.bytes)}`;
}

function formatCoverBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * A provider labels a download with the album it came from, which in a hybrid
 * album is another edition. What the catalogue does not fill here is dropped.
 */
const PROVIDER_EDITION_TAGS: ReadonlyArray<readonly [key: string, label: string, ffmpegKey: string]> = [
  ["album_sort", "Album Sort", "ALBUMSORT"],
  ["album_title", "Provider Album Title", "ALBUMTITLE"],
  ["asin", "ASIN", "ASIN"],
  ["barcode", "Barcode", "BARCODE"],
  ["catalog_number", "Catalog Number", "CATALOGNUMBER"],
  ["comment", "Comment", "comment"],
  ["compilation", "Compilation", "COMPILATION"],
  ["contact", "Contact", "CONTACT"],
  ["disc_subtitle", "Disc Subtitle", "DISCSUBTITLE"],
  ["organization", "Organization", "ORGANIZATION"],
  ["year", "Year", "YEAR"],
];

type EmbeddedCoverContext = {
  byAlbum: Map<string, Promise<string | null>>;
  temporaryDirectories: string[];
  warnings: string[];
  /** Preview resolves a cover without deleting or refetching it. */
  repair: boolean;
};

type EmbeddedCoverSyncOutcome = "embedded" | "unchanged" | "failed";

// How many files the retag preview/status reads at once. Disk/parse bound, so a
// modest fan-out (matching the artwork/refresh services) is the sweet spot.
const RETAG_EVALUATION_CONCURRENCY = 8;
const RETAG_APPLY_QUERY_BATCH_SIZE = 250;

function yieldRetagToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function resolvePreferredEmbeddedCover(
  row: RetagTrackRow,
  config: MetadataConfig,
  _resolvedMediaPath: string,
  context: EmbeddedCoverContext,
): Promise<string | null> {
  // Prefer an edition MediaCover when this release group has more than one
  // monitored edition with its own art; otherwise the release-group cache.
  // No fetch at tag-write time.
  const releaseMbid = String(row.canonical_release_mbid || "").trim();
  const albumMbid = String(row.canonical_release_group_mbid || row.album_mb_release_group_id || "").trim();
  if (!releaseMbid && !albumMbid) return null;

  const key = `cover:${row.library_root}:${releaseMbid || albumMbid}:${config.album_cover_resolution}`;
  let pending = context.byAlbum.get(key);
  if (!pending) {
    pending = (async () => {
      const { getPreferredCachedAlbumCoverPath } = await import("../metadata/media-cover-service.js");
      const cover = getPreferredCachedAlbumCoverPath({
        releaseMbid: releaseMbid || null,
        albumMbid: albumMbid || null,
        libraryRoot: row.library_root,
      });
      try {
        return await resolveUsableAlbumCover(row, _resolvedMediaPath, cover, context);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "unreadable image";
        context.warnings.push(`Album cover is unreadable (${reason}); tags were written without an embedded cover`);
        return null;
      }
    })();
    context.byAlbum.set(key, pending);
  }
  return pending;
}

async function prepareStagedEmbeddedCover(
  coverPath: string,
  config: MetadataConfig,
  mediaPath: string,
  context: EmbeddedCoverContext,
): Promise<string | null> {
  const key = `staged:${coverPath}:${config.album_cover_resolution}`;
  let pending = context.byAlbum.get(key);
  if (!pending) {
    pending = prepareEmbeddedAudioCover(
      mediaPath,
      coverPath,
      context.temporaryDirectories,
      config.album_cover_resolution,
    ).catch((error) => {
      const reason = error instanceof Error ? error.message : "unreadable image";
      context.warnings.push(`Staged album cover is unreadable (${reason}); falling back to cached artwork`);
      return null;
    });
    context.byAlbum.set(key, pending);
  }
  return pending;
}

async function resolveLyricsForRetagRow(
  row: RetagTrackRow,
  mediaPath: string,
  resolved?: Map<number, ResolvedLyrics | null>,
): Promise<{ text?: string | null; subtitles?: string | null } | null> {
  return resolved?.has(row.id) ? resolved.get(row.id)! : (await resolveFileLyrics(mediaPath)).lyrics;
}

function shouldSkipEmbeddedAudioTagWrite(row: RetagTrackRow): boolean {
  // These containers cannot store Picard's multi-value fields. ffmpeg would
  // write one joined string or fail the mux. Leave the file unchanged.
  const extension = String(row.extension || "").toLowerCase().replace(/^\./, "");
  return extension === "ape" || extension === "wma" || extension === "mp2" || extension === "alac";
}

function resolveTagPolicy(config: MetadataConfig): WriteAudioTagsPolicy {
  return config.write_audio_tags_policy ?? "no";
}

export function isAudioTagMaintenanceEnabled(
  config: MetadataConfig,
  quality: QualityConfig = getConfigSection("quality"),
): boolean {
  return resolveTagPolicy(config) !== "no"
    || config.embed_replaygain !== false
    || config.enable_fingerprinting === true
    || quality.embed_cover === true;
}

function normalizeReleaseDate(value: string | null | undefined): string | null {
  const raw = String(value || "").trim();
  if (!raw) {
    return null;
  }

  const match = raw.match(/^\d{4}(?:-\d{2}-\d{2})?/);
  return match ? match[0] : raw;
}

export function parseArtistCreditNames(artistCredit?: string | null, data?: string | null): string[] {
  const names: string[] = [];

  if (data) {
    try {
      const parsed = JSON.parse(data);
      // Structured `Recordings.credits` is a top-level `[{id,name,join_phrase}]`
      // array; a provider blob (or legacy row) nests it under `artist-credit`.
      const credits = Array.isArray(parsed)
        ? parsed
        : (parsed["artist-credit"] || parsed.artistCredits || parsed.artist_credits);
      if (Array.isArray(credits)) {
        for (const credit of credits) {
          const name = String(credit?.name || credit?.artist?.name || "").trim();
          if (name) {
            names.push(name);
          }
        }
      }
    } catch {
      // Ignore malformed MusicBrainz payloads and fall back below.
    }
  }

  const fallbackCredit = String(artistCredit || "").trim();
  if (names.length === 0 && fallbackCredit) {
    names.push(fallbackCredit);
  }

  return Array.from(new Set(names));
}

export function parseArtistCreditIds(data?: string | null): string[] {
  if (!data) return [];
  try {
    const parsed = JSON.parse(data);
    const credits = Array.isArray(parsed) ? parsed : parsed["artist-credit"] || parsed.artistCredits || parsed.artist_credits || [];
    if (!Array.isArray(credits)) return [];
    return [...new Set(credits.map(credit => String(credit?.artist?.id || credit?.id || "").trim()).filter(Boolean))];
  } catch { return []; }
}

/** Full credit string with MusicBrainz join phrases ("A feat. B"), or null when only names are known. */
export function parseArtistCreditString(data?: string | null): string | null {
  if (!data) return null;
  try {
    const parsed = JSON.parse(data);
    const credits = Array.isArray(parsed) ? parsed : parsed["artist-credit"] || parsed.artistCredits || parsed.artist_credits;
    if (!Array.isArray(credits) || credits.length === 0) return null;
    const hasJoinPhrases = credits.some(credit => typeof (credit?.join_phrase ?? credit?.joinphrase) === "string");
    if (!hasJoinPhrases) return null;
    const text = credits.map(credit => {
      const name = String(credit?.name || credit?.artist?.name || "").trim();
      const join = String(credit?.join_phrase ?? credit?.joinphrase ?? "");
      return name + join;
    }).join("").trim();
    return text || null;
  } catch { return null; }
}

/** Sort-name credit with the recording's MusicBrainz join phrases when they line up ("Buuren, Armin van feat. Adel, Sharon den"). */
export function joinSortCredit(data: string | null | undefined, sortNames: string[]): string {
  try {
    const parsed = data ? JSON.parse(data) : null;
    const credits = Array.isArray(parsed) ? parsed : parsed?.["artist-credit"] || parsed?.artistCredits || parsed?.artist_credits;
    if (Array.isArray(credits) && credits.length === sortNames.length) {
      return credits.map((credit, index) => sortNames[index] + String(credit?.join_phrase ?? credit?.joinphrase ?? (index < credits.length - 1 ? ", " : ""))).join("").trim();
    }
  } catch { /* fall through */ }
  return sortNames.join(", ");
}

/** One name of a track's artist credit, in credit order. */
export type TrackArtistCreditPart = {
  /** Credited artist MBID ("" when unknown). */
  artistMbid: string;
  /** The artist's own MusicBrainz name ("Afrojack", "The Supremes"). */
  artistName: string;
  /** MusicBrainz sort name, or null when unknown. */
  artistSortName: string | null;
  /** Name as credited on this track ("Diana Ross & The Supremes"). */
  creditedName: string;
  /** Join phrase after this name (" feat. ", " & ", ""). */
  joinPhrase: string;
};

export type TrackArtistTagPlan = {
  /** ARTIST: the printed track credit with join phrases (Picard `artist`). */
  artist: string;
  /** ARTISTS: each credited artist once, by MusicBrainz name (Picard `artists`). */
  artists: string[];
  /** MUSICBRAINZ_ARTISTID: every credited artist, in credit order. */
  artistMbids: string[];
  /** ARTISTSORT: sort names with the same join phrases, or null when any sort name is unknown. */
  artistSort: string | null;
};

/**
 * Track artist tags from one artist credit. ARTIST keeps the credit as
 * printed (credited-as names and join phrases); ARTISTS, the MBIDs and the
 * sort credit come from the same credit, so they always describe the same
 * people. ARTISTS uses each artist's own MusicBrainz name, which keeps one
 * spelling per MBID: Jellyfin and Navidrome split artists on ARTISTS, and two
 * spellings of one artist become two artists there.
 */
export function planTrackArtistTags(parts: TrackArtistCreditPart[], fallbackName: string): TrackArtistTagPlan {
  const credit = parts
    .map((part) => ({
      ...part,
      artistMbid: String(part.artistMbid || "").trim().toLowerCase(),
      artistName: String(part.artistName || "").trim(),
      creditedName: String(part.creditedName || part.artistName || "").trim(),
      artistSortName: String(part.artistSortName || "").trim() || null,
      joinPhrase: String(part.joinPhrase ?? ""),
    }))
    .filter((part) => part.creditedName || part.artistName);
  if (credit.length === 0) {
    const name = String(fallbackName || "").trim() || "Unknown Artist";
    return { artist: name, artists: [name], artistMbids: [], artistSort: null };
  }
  const joinAt = (index: number, joinPhrase: string) => (index < credit.length - 1 ? (joinPhrase || ", ") : "");
  const artist = collapseWhitespace(credit.map((part, index) => part.creditedName + joinAt(index, part.joinPhrase)).join(""));
  const artists = dedupeNames(credit.map((part) => part.artistName || part.creditedName));
  const artistMbids = [...new Set(credit.map((part) => part.artistMbid).filter(Boolean))];
  const artistSort = credit.every((part) => part.artistSortName)
    ? collapseWhitespace(credit.map((part, index) => `${part.artistSortName}${joinAt(index, part.joinPhrase)}`).join(""))
    : null;
  return { artist, artists, artistMbids, artistSort };
}

/** Recording credit JSON (`[{id,name,join_phrase}]` or `{artist-credit: [...]}`) as credit parts without names. */
export function parseRecordingCreditParts(data?: string | null): TrackArtistCreditPart[] {
  if (!data) return [];
  try {
    const parsed = JSON.parse(data);
    const credits = Array.isArray(parsed) ? parsed : parsed?.["artist-credit"] || parsed?.artistCredits || parsed?.artist_credits;
    if (!Array.isArray(credits)) return [];
    return credits.flatMap((credit) => {
      const creditedName = String(credit?.name || credit?.artist?.name || "").trim();
      if (!creditedName) return [];
      return [{
        artistMbid: String(credit?.artist?.id || credit?.id || "").trim(),
        artistName: String(credit?.artist?.name || "").trim(),
        artistSortName: String(credit?.artist?.["sort-name"] || "").trim() || null,
        creditedName,
        joinPhrase: String(credit?.join_phrase ?? credit?.joinphrase ?? ""),
      }];
    });
  } catch {
    return [];
  }
}

/** The published MusicBrainz credit of one track (TrackArtistCredits), in credit order. */
export const TRACK_ARTIST_CREDIT_LOOKUP_SQL = `
    SELECT
      lower(artist.mbid) AS artist_mbid,
      artist.name AS artist_name,
      artist.sort_name AS artist_sort_name,
      credit.credited_name,
      credit.join_phrase
    FROM TrackArtistCredits credit
    JOIN Tracks track ON track.id = credit.track_id
    JOIN ArtistMetadata artist ON artist.id = credit.artist_id
    WHERE track.mbid = ?
    ORDER BY credit.ordinal
`;

export function readTrackArtistCreditNames(trackMbid: string): TrackArtistCreditPart[] {
  const rows = db.prepare(TRACK_ARTIST_CREDIT_LOOKUP_SQL).all(String(trackMbid || "").trim().toLowerCase()) as Array<{
    artist_mbid: string; artist_name: string; artist_sort_name: string | null; credited_name: string; join_phrase: string;
  }>;
  return rows.map((row) => ({
    artistMbid: row.artist_mbid,
    artistName: row.artist_name,
    artistSortName: row.artist_sort_name,
    creditedName: row.credited_name,
    joinPhrase: row.join_phrase,
  }));
}

/** The MusicBrainz credit of one recording (RecordingArtistCredits), in credit order. */
export const RECORDING_ARTIST_CREDIT_LOOKUP_SQL = `
    SELECT
      lower(artist.mbid) AS artist_mbid,
      artist.name AS artist_name,
      artist.sort_name AS artist_sort_name,
      credit.credited_name,
      credit.join_phrase
    FROM RecordingArtistCredits credit
    JOIN Recordings recording ON recording.id = credit.recording_id
    JOIN ArtistMetadata artist ON artist.id = credit.artist_id
    WHERE recording.mbid = ?
    ORDER BY credit.ordinal
`;

export function readRecordingArtistCreditNames(recordingMbid: string): TrackArtistCreditPart[] {
  const rows = db.prepare(RECORDING_ARTIST_CREDIT_LOOKUP_SQL).all(String(recordingMbid || "").trim().toLowerCase()) as Array<{
    artist_mbid: string; artist_name: string; artist_sort_name: string | null; credited_name: string; join_phrase: string;
  }>;
  return rows.map((row) => ({
    artistMbid: row.artist_mbid,
    artistName: row.artist_name,
    artistSortName: row.artist_sort_name,
    creditedName: row.credited_name,
    joinPhrase: row.join_phrase,
  }));
}

/**
 * Refresh the published MusicBrainz credits of these files before planning
 * their tags. Never throws: a catalogue outage or a held HDD permit leaves the
 * stored credit in place and tagging continues.
 */
export async function syncTrackArtistCredits(trackFileIds: number[]): Promise<void> {
  try {
    const { TrackArtistCreditSync } = await import("../metadata/track-artist-credit-sync.js");
    await TrackArtistCreditSync.syncForTrackFiles(trackFileIds);
  } catch (error) {
    console.warn(`[AudioTagService] Track credit sync skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Track credit parts with locale names (Picard semantics): the artist name and
 * sort name are translated; the credited-as name only when it is the plain
 * MusicBrainz name, so a real credited spelling ("AFROJACK") stays printed.
 */
export function translateTrackArtistCreditParts(
  parts: TrackArtistCreditPart[],
  options: ArtistNameTranslationOptions,
): TrackArtistCreditPart[] {
  if (!options.enabled) return parts;
  return parts.map((part) => {
    const translated = translateStoredArtistName(part.artistMbid, part.artistName, part.artistSortName, options);
    if (!translated.translated) return part;
    return {
      ...part,
      artistName: translated.name,
      artistSortName: translated.sortName,
      creditedName: part.creditedName === part.artistName ? translated.name : part.creditedName,
    };
  });
}

/** Case-insensitive de-duplication that keeps the first spelling and order. */
export function dedupeNames(names: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of names) {
    const name = String(raw || "").trim();
    const key = name.toLocaleLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result;
}

/** Tags written as one field per value, joined with "; " in managed tag values. */
export const MULTI_VALUE_TAG_KEYS = new Set([
  "artists", "album_artists", "album_artist_mbids", "label", "catalog_number", ...CREDIT_TAG_KEYS,
]);
export const MULTI_VALUE_SEPARATOR = "; ";

export function splitMultiValue(value: string | null | undefined): string[] {
  return String(value || "").split(/\s*[;\0]\s*/).map(item => item.trim()).filter(Boolean);
}

export type AlbumArtistTagPlan = {
  /** ALBUMARTIST: one primary artist, or the full credit in Picard mode. */
  albumArtist: string;
  /** MUSICBRAINZ_ALBUMARTISTID values matching `albumArtist`. */
  albumArtistMbids: string[];
  /** ALBUMARTISTSORT for the same people as `albumArtist`, or null when a sort name is missing. */
  albumArtistSort: string | null;
  /** ALBUMARTISTS: every credited album artist (credited-as, MusicBrainz order). */
  creditNames: string[];
  /** All album-artist MBIDs (multi-value). */
  creditMbids: string[];
  /** Release credited to MusicBrainz "Various Artists" (COMPILATION=1, Picard semantics). */
  compilation: boolean;
};


type AlbumArtistPart = {
  credit: string;
  mbName: string;
  mbid: string;
  join: string;
  sort: string | null;
};

/** Printed credit. An empty join phrase becomes ", ", matching Picard. */
function printJoined(parts: AlbumArtistPart[], text: (part: AlbumArtistPart) => string): string {
  return collapseWhitespace(parts.map((part, index) => {
    const join = index < parts.length - 1 ? (part.join || ", ") : "";
    return text(part) + join;
  }).join(""));
}

function sortOf(parts: AlbumArtistPart[]): string | null {
  if (parts.length === 0 || parts.some((part) => !part.sort)) return null;
  return printJoined(parts, (part) => part.sort || "");
}

/**
 * Plex and Jellyfin create one artist per distinct ALBUMARTIST string, so a
 * full credit ("A & B") splits an artist's discography. `plex_jellyfin` writes
 * one MusicBrainz name there (or Various Artists). `picard` writes the release
 * credit with MusicBrainz join phrases. ALBUMARTISTS is the credited-as list
 * in both modes. `fullCredit: true` is the old boolean and means `picard`.
 */
export function planAlbumArtistTags(input: {
  /** Release credited-as strings. Picard ALBUMARTIST and ALBUMARTISTS. */
  creditNames: string[];
  /** MusicBrainz artist names, aligned with `creditMbids`. Plex ALBUMARTIST reads this. */
  artistNames: string[];
  creditMbids: string[];
  /** MusicBrainz join phrases, aligned with the credit. Empty joins print as ", ". */
  joinPhrases?: Array<string | null | undefined>;
  /** MusicBrainz sort names, aligned with the credit. */
  sortNames?: Array<string | null | undefined>;
  ownerMbid: string | null;
  ownerName: string | null;
  /** @deprecated Use `mode`. `true` selects Picard. */
  fullCredit?: boolean;
  mode?: AlbumArtistMode;
  fallbackName: string;
}): AlbumArtistTagPlan {
  const mode: AlbumArtistMode = input.mode ?? (input.fullCredit ? "picard" : "plex_jellyfin");
  const count = Math.max(input.creditNames.length, input.artistNames.length, input.creditMbids.length);
  const seen = new Set<string>();
  const parts: AlbumArtistPart[] = [];
  for (let index = 0; index < count; index += 1) {
    const credit = String(input.creditNames[index] || "").trim();
    const mbName = String(input.artistNames[index] || "").trim();
    const mbid = String(input.creditMbids[index] || "").trim().toLowerCase();
    const key = (credit || mbName).toLocaleLowerCase();
    if (!key && !mbid) continue;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    parts.push({
      credit: credit || mbName,
      mbName,
      mbid,
      join: String(input.joinPhrases?.[index] ?? ""),
      sort: String(input.sortNames?.[index] || "").trim() || null,
    });
  }
  const creditNames = parts.map((part) => part.credit).filter(Boolean);
  const creditMbids = [...new Set(parts.map((part) => part.mbid).filter(Boolean))];
  const owner = input.ownerMbid?.toLowerCase() || null;
  const va = parts.find((part) => part.mbid === VARIOUS_ARTISTS_MBID);
  if (va) {
    return {
      albumArtist: va.mbName || "Various Artists",
      albumArtistMbids: [VARIOUS_ARTISTS_MBID],
      albumArtistSort: va.sort || "Various Artists",
      creditNames,
      creditMbids,
      compilation: true,
    };
  }
  if (mode === "picard") {
    const printed = parts.length > 0 ? printJoined(parts, (part) => part.credit) : "";
    return {
      albumArtist: printed || input.ownerName || input.fallbackName,
      albumArtistMbids: creditMbids.length ? creditMbids : (owner ? [owner] : []),
      albumArtistSort: sortOf(parts),
      creditNames,
      creditMbids,
      compilation: false,
    };
  }
  const primary = (owner ? parts.find((part) => part.mbid === owner) : undefined) ?? parts[0];
  const primaryMbid = primary?.mbid || owner;
  const primaryName = primary?.mbName
    || (primaryMbid && primaryMbid === owner ? input.ownerName : null)
    || input.ownerName
    || input.fallbackName;
  return {
    albumArtist: primaryName,
    albumArtistMbids: primaryMbid ? [primaryMbid] : [],
    albumArtistSort: primary?.sort ?? null,
    creditNames,
    creditMbids,
    compilation: false,
  };
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * MusicBrainz primary type, then each secondary type, lowercase and de-duplicated.
 * Serialized with `;` and no space (`album;remix`) so it does not match the old
 * single-field value `album; compilation` and a retag rewrites those files.
 */
export function formatReleaseTypeTag(
  primaryType: string | null | undefined,
  secondaryTypesRaw: string | null | undefined,
): string | null {
  const types: string[] = [];
  const push = (value: string) => {
    const type = value.trim().toLowerCase();
    if (type && !types.includes(type)) types.push(type);
  };
  if (primaryType) push(primaryType);
  const raw = String(secondaryTypesRaw || "").trim();
  if (raw) {
    let secondary: string[] = [];
    if (raw.startsWith("[")) {
      secondary = parseJsonStringList(raw);
    } else {
      secondary = raw.split(/[;,]/);
    }
    for (const type of secondary) push(type);
  }
  return types.length > 0 ? types.join(";") : null;
}

function releaseTypePartsFromUnknown(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return items
    .flatMap((item) => String(item).split("\u0000"))
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * One stored field keeps its text, including the legacy "album; compilation"
 * spacing. Separate fields serialize as album;remix so a retag can tell them apart.
 */
function joinReleaseTypeParts(parts: string[]): string | null {
  const restored = restoreReleaseTypeParts(parts);
  if (restored.length === 0) return null;
  if (restored.length === 1) return restored[0];
  return restored.join(";");
}

function readNativeReleaseTypeParts(metadata: mm.IAudioMetadata, keys: string[]): string[] | null {
  const wanted = new Set(keys.map((key) => key.toLowerCase()));
  for (const tagSet of Object.values(metadata.native || {})) {
    const parts: string[] = [];
    for (const tag of tagSet as Array<{ id?: string; value?: unknown }>) {
      if (!buildNativeTagAliases(String(tag?.id || "")).some((alias) => wanted.has(alias))) continue;
      const items = Array.isArray(tag.value) ? tag.value : [tag.value];
      for (const item of items) {
        if (typeof item === "string" && item.trim()) parts.push(...item.split("\u0000"));
      }
    }
    const trimmed = parts.map((part) => part.trim()).filter(Boolean);
    if (trimmed.length) return trimmed;
  }
  return null;
}

function currentReleaseTypeValue(
  metadata: mm.IAudioMetadata,
  lookup: Map<string, string>,
  tag: ManagedTag,
): string | null {
  const common = metadata.common as Record<string, any>;
  const fallback = () => getLookupValue(lookup, [tag.ffmpegKey, ...(tag.aliases || [])]);
  const native = readNativeReleaseTypeParts(metadata, [
    tag.ffmpegKey,
    ...(tag.aliases || []),
    "releasetype",
    "musicbrainz album type",
  ]);
  if (native) return joinReleaseTypeParts(native) ?? fallback();
  return joinReleaseTypeParts(releaseTypePartsFromUnknown(common.releasetype)) ?? fallback();
}

function restoreReleaseTypeParts(parts: string[]): string[] {
  const restored: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const current = parts[index] || "";
    const next = parts[index + 1] || "";
    if (current.toLowerCase() === "mixtape" && next.toLowerCase() === "street") {
      restored.push("mixtape/street");
      index += 1;
      continue;
    }
    restored.push(current);
  }
  return restored;
}

function normalizeValue(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (Array.isArray(value)) {
    const normalizedItems = value
      .map((item) => normalizeValue(item))
      .filter((item): item is string => Boolean(item));
    return normalizedItems.length > 0 ? normalizedItems.join(", ") : null;
  }

  if (typeof value === "object") {
    const maybePosition = value as { no?: number; of?: number; text?: unknown };
    if (typeof maybePosition.no === "number" || typeof maybePosition.of === "number") {
      const no = Number.isFinite(maybePosition.no) ? Number(maybePosition.no) : null;
      const of = Number.isFinite(maybePosition.of) ? Number(maybePosition.of) : null;
      if (no !== null && of !== null && of > 0) {
        return `${no}/${of}`;
      }
      if (no !== null) {
        return String(no);
      }
      if (of !== null && of > 0) {
        return `0/${of}`;
      }
    }

    if ("text" in maybePosition) {
      return normalizeValue(maybePosition.text);
    }

    return collapseWhitespace(String(value));
  }

  return collapseWhitespace(String(value));
}

function normalizeComparableValue(value: string | null): string | null {
  if (!value) {
    return null;
  }

  const normalized = collapseWhitespace(value);
  return normalized ? normalized : null;
}

export function isTagValueEqual(tagKey: string, current: string | null, target: string | null): boolean {
  if (tagKey === "release_type") {
    const currentText = (current || "").trim();
    const targetText = (target || "").trim();
    if (currentText.toLowerCase() === targetText.toLowerCase()) return true;
    // One field written as "album; compilation" is the old fingerprint. It must
    // stay unequal to the multi-value form "album;compilation" so a retag
    // rewrites the file. ID3v2.3's slash-joined readback is the same list.
    if (/;\s/.test(currentText) && !/;\s/.test(targetText)) return false;
    return releaseTypeTokens(currentText).join(";") === releaseTypeTokens(targetText).join(";");
  }
  if (tagKey === "isrc") {
    const actual = parseRecordingIsrcs(current).sort();
    const expected = parseRecordingIsrcs(target).sort();
    return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
  }
  if (tagKey === "album_artist_mbids") {
    const ids = (raw: string | null) => [...new Set(splitMultiValue(raw).map(id => id.toLowerCase()))].sort();
    return JSON.stringify(ids(current)) === JSON.stringify(ids(target));
  }
  if (tagKey === "involved_people" || tagKey === "performer") {
    return JSON.stringify(splitMultiValue(current).sort()) === JSON.stringify(splitMultiValue(target).sort());
  }
  if (MULTI_VALUE_TAG_KEYS.has(tagKey)) {
    return JSON.stringify(splitMultiValue(current)) === JSON.stringify(splitMultiValue(target));
  }
  if (tagKey === "compilation") {
    const flag = (raw: string | null) => /^(1|true|yes)$/i.test(String(raw || "").trim());
    return flag(current) === flag(target);
  }
  if (tagKey === "musicbrainz_artistid" || tagKey === "musicbrainz_albumartistid") {
    const values = (raw: string | null) => [...new Set((raw || "").toLowerCase().split(/[;,/\s]+/).filter(Boolean))].sort();
    return JSON.stringify(values(current)) === JSON.stringify(values(target));
  }
  if (tagKey === "lyrics") {
    return (current || "").replace(/\r\n?/gu, "\n").trim()
      === (target || "").replace(/\r\n?/gu, "\n").trim();
  }
  const normCurrent = normalizeComparableValue(current);
  const normTarget = normalizeComparableValue(target);
  if (normCurrent === normTarget) {
    return true;
  }
  if (!normCurrent || !normTarget) {
    return false;
  }

  if (tagKey === "genre" || tagKey === "label") {
    const splitItems = (s: string) =>
      s
        .split(/[;,/\n]+/)
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);
    const currSet = new Set(splitItems(normCurrent));
    const targSet = new Set(splitItems(normTarget));
    if (currSet.size === targSet.size && Array.from(currSet).every((v) => targSet.has(v))) {
      return true;
    }
  }

  if (tagKey === "artist" || tagKey === "album_artist") {
    const splitItems = (s: string) =>
      s
        .split(/[;,/\n]+/)
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);
    const currList = splitItems(normCurrent);
    const targList = splitItems(normTarget);
    if (currList.length === targList.length && currList.every((v, i) => v === targList[i])) {
      return true;
    }
  }

  if (tagKey === "date" || tagKey === "original_date") {
    const currDate = normalizeReleaseDate(normCurrent);
    const targDate = normalizeReleaseDate(normTarget);
    if (currDate && targDate) {
      if (currDate === targDate) {
        return true;
      }
      // If one of the dates is year-only (e.g. ID3v2.3 TYER/TORY container limit),
      // and the other starts with that exact year, treat as matching.
      if (
        (currDate.length === 4 && targDate.startsWith(currDate)) ||
        (targDate.length === 4 && currDate.startsWith(targDate))
      ) {
        return true;
      }
    }
  }

  if (tagKey === "itunesadvisory") {
    const numCurr = Number(normCurrent);
    const numTarg = Number(normTarget);
    if (!Number.isNaN(numCurr) && !Number.isNaN(numTarg)) {
      return numCurr === numTarg;
    }
  }

  if (tagKey === "replaygain_track_gain" || tagKey === "replaygain_track_peak"
    || tagKey === "replaygain_album_gain" || tagKey === "replaygain_album_peak") {
    const numCurr = parseFloat(normCurrent);
    const numTarg = parseFloat(normTarget);
    if (!Number.isNaN(numCurr) && !Number.isNaN(numTarg)) {
      return Math.abs(numCurr - numTarg) <= 0.02;
    }
  }

  if (tagKey === "comment") {
    const cleanCurr = normCurrent.replace(/\r\n/g, "\n").trim();
    const cleanTarg = normTarget.replace(/\r\n/g, "\n").trim();
    return cleanCurr === cleanTarg;
  }

  if (tagKey === "release_country") {
    const currLower = normCurrent.toLowerCase();
    const targLower = normTarget.toLowerCase();
    if (currLower === targLower) return true;
    const currItems = currLower.split(/[,;/]+/).map((s) => s.trim());
    const targItems = targLower.split(/[,;/]+/).map((s) => s.trim());
    if (currItems.some((c) => targItems.includes(c))) return true;
  }

  return false;
}

/** Normalize AlbumEditions.country (plain code or JSON array string) for tags. Matches Lidarr FirstOrDefault(). */
function formatReleaseCountryTag(value: unknown): string | null {
  const raw = String(value || "").trim();
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const countries = parsed
        .map((item) => formatReleaseCountryTag(item))
        .filter((country): country is string => Boolean(country));
      return countries.length > 0 ? countries[0] : null;
    }
  } catch {
    // Scalar path below.
  }

  const withoutBrackets = raw.replace(/^\[+|\]+$/g, "").trim();
  if (!withoutBrackets) return null;
  return withoutBrackets.toLowerCase() === "worldwide" ? "Worldwide" : withoutBrackets;
}

function buildNativeTagAliases(rawId: string): string[] {
  const normalized = rawId.trim().toLowerCase();
  if (!normalized) {
    return [];
  }

  const aliases = new Set<string>([normalized]);
  if (normalized.startsWith("txxx:")) {
    aliases.add(normalized.slice(5));
  }
  if (normalized.startsWith("----:com.apple.itunes:")) {
    aliases.add(normalized.slice("----:com.apple.itunes:".length));
  }
  if (normalized.startsWith("com.apple.itunes:")) {
    aliases.add(normalized.slice("com.apple.itunes:".length));
  }
  if (normalized.includes(":")) {
    aliases.add(normalized.split(":").pop() || normalized);
  }

  return Array.from(aliases);
}

function buildNativeLookup(metadata: mm.IAudioMetadata): Map<string, string> {
  const lookup = new Map<string, string>();

  for (const tagSet of Object.values(metadata.native || {})) {
    for (const tag of tagSet as Array<{ id?: string; value?: unknown }>) {
      const text = tag?.id === "USLT" && tag.value && typeof tag.value === "object"
        ? (tag.value as { text?: unknown }).text : tag?.value;
      const value = typeof text === "string" ? text.trim() : normalizeValue(text);
      if (!value) {
        continue;
      }

      for (const alias of buildNativeTagAliases(String(tag?.id || ""))) {
        if (!lookup.has(alias)) {
          lookup.set(alias, value);
        }
      }
    }
  }

  return lookup;
}

function getLookupValue(lookup: Map<string, string>, aliases: string[]): string | null {
  for (const alias of aliases) {
    const value = lookup.get(alias.toLowerCase());
    if (value) {
      return value;
    }
  }

  return null;
}

function isNumericMp4NativeId(rawId: string): boolean {
  return rawId.length === 4 && Array.from(rawId).some((char) => char.charCodeAt(0) < 32);
}

function hasNumericMp4NativeIds(metadata: mm.IAudioMetadata): boolean {
  return Object.values(metadata.native || {}).some((tagSet) =>
    (tagSet as Array<{ id?: string }>).some((tag) => isNumericMp4NativeId(String(tag?.id || ""))),
  );
}

function mp4NativeIdForIndex(index: number): string {
  const id = Buffer.alloc(4);
  id.writeUInt32BE(index, 0);
  return id.toString("latin1");
}

function readMp4MdtaKeyMap(filePath: string): Map<string, string> {
  const keyMap = new Map<string, string>();
  let fd: number | null = null;

  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    const header = Buffer.alloc(16);

    const readAtomHeader = (position: number, rangeEnd: number): { size: number; type: string; headerSize: number } | null => {
      if (position + 8 > rangeEnd) {
        return null;
      }

      const read = fs.readSync(fd!, header, 0, 16, position);
      if (read < 8) {
        return null;
      }

      let size = header.readUInt32BE(0);
      const type = header.toString("latin1", 4, 8);
      let headerSize = 8;
      if (size === 1) {
        if (read < 16) {
          return null;
        }
        size = Number(header.readBigUInt64BE(8));
        headerSize = 16;
      } else if (size === 0) {
        size = rangeEnd - position;
      }

      if (!Number.isFinite(size) || size < headerSize || position + size > rangeEnd) {
        return null;
      }

      return { size, type, headerSize };
    };

    const parseKeysBox = (payloadStart: number, payloadEnd: number) => {
      const length = payloadEnd - payloadStart;
      if (length < 8 || length > 1024 * 1024) {
        return;
      }

      const buffer = Buffer.alloc(length);
      fs.readSync(fd!, buffer, 0, length, payloadStart);
      let offset = 4; // version/flags
      const count = buffer.readUInt32BE(offset);
      offset += 4;

      for (let index = 1; index <= count && offset + 8 <= buffer.length; index++) {
        const keySize = buffer.readUInt32BE(offset);
        if (keySize < 8 || offset + keySize > buffer.length) {
          break;
        }

        const keyName = buffer.toString("utf8", offset + 8, offset + keySize).replace(/\0+$/g, "").trim();
        if (keyName) {
          keyMap.set(mp4NativeIdForIndex(index), keyName);
        }
        offset += keySize;
      }
    };

    const walkAtoms = (start: number, end: number) => {
      let position = start;
      while (position + 8 <= end) {
        const atom = readAtomHeader(position, end);
        if (!atom) {
          break;
        }

        const payloadStart = position + atom.headerSize + (atom.type === "meta" ? 4 : 0);
        const payloadEnd = position + atom.size;
        if (atom.type === "keys") {
          parseKeysBox(position + atom.headerSize, payloadEnd);
        } else if (atom.type === "moov" || atom.type === "udta" || atom.type === "meta") {
          walkAtoms(payloadStart, payloadEnd);
        }

        position += atom.size;
      }
    };

    walkAtoms(0, stat.size);
  } catch {
    return keyMap;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }

  return keyMap;
}

function mergeMp4KeyedNativeLookup(metadata: mm.IAudioMetadata, lookup: Map<string, string>, filePath: string) {
  if (!hasNumericMp4NativeIds(metadata)) {
    return;
  }

  const keyMap = readMp4MdtaKeyMap(filePath);
  if (keyMap.size === 0) {
    return;
  }

  for (const tagSet of Object.values(metadata.native || {})) {
    for (const tag of tagSet as Array<{ id?: string; value?: unknown }>) {
      const keyName = keyMap.get(String(tag?.id || ""));
      if (!keyName) {
        continue;
      }

      const value = typeof tag?.value === "string" ? tag.value.trim() : normalizeValue(tag?.value);
      if (!value) {
        continue;
      }

      for (const alias of buildNativeTagAliases(keyName)) {
        lookup.set(alias, value);
      }
    }
  }
}

/**
 * Every value of a multi-value field (one Vorbis field / ID3 text string /
 * iTunes string per value), joined with "; ". The generic lookup keeps only
 * the first value, which would make a multi-value tag look perpetually stale.
 */
function readNativeMultiValue(metadata: mm.IAudioMetadata, keys: string[]): string | null {
  const wanted = new Set(keys.map(key => key.toLowerCase()));
  for (const tagSet of Object.values(metadata.native || {})) {
    const values: string[] = [];
    for (const tag of tagSet as Array<{ id?: string; value?: unknown }>) {
      if (!buildNativeTagAliases(String(tag?.id || "")).some(alias => wanted.has(alias))) continue;
      const items = Array.isArray(tag.value) ? tag.value : [tag.value];
      for (const item of items) {
        if (typeof item === "string") values.push(...splitMultiValue(item));
        // music-metadata gives the ID3 people lists TIPL and TMCL as { role: names }.
        else if (item && typeof item === "object") {
          for (const [role, names] of Object.entries(item)) for (const name of [names].flat()) values.push(role, String(name));
        }
      }
    }
    if (values.length) return values.join(MULTI_VALUE_SEPARATOR);
  }
  return null;
}

export function getCurrentTagValue(metadata: mm.IAudioMetadata, lookup: Map<string, string>, tag: ManagedTag): string | null {
  const common = metadata.common as Record<string, any>;
  const fallback = () => getLookupValue(lookup, [tag.ffmpegKey, ...(tag.aliases || [])]);

  if (MULTI_VALUE_TAG_KEYS.has(tag.key)) {
    const native = readNativeMultiValue(metadata, [tag.ffmpegKey, ...(tag.aliases || [])]);
    if (native) return native;
    // music-metadata often keeps every label on common.label and nothing in native.
    if (tag.key === "label") {
      const labels = Array.isArray(common.label) ? common.label : (common.label ? [common.label] : []);
      const joined = labels.map((item: unknown) => String(item).trim()).filter(Boolean).join(MULTI_VALUE_SEPARATOR);
      return joined || fallback();
    }
    return fallback();
  }
  if (tag.key === "release_type") {
    return currentReleaseTypeValue(metadata, lookup, tag);
  }
  if (tag.key === "compilation") {
    if (common.compilation === true) return "1";
    const raw = fallback();
    return raw && /^(1|true|yes)$/i.test(raw) ? "1" : null;
  }

  switch (tag.key) {
    case "lyrics":
      // music-metadata parses Vorbis LYRICS into timed objects and
      // normalizeValue joins them with ", ", which never matches the LRC
      // string we wrote. Prefer the native tag we actually embedded.
      return fallback() || normalizeValue(common.lyrics);
    case "title":
      return normalizeValue(common.title) || fallback();
    case "artist":
      return normalizeValue(common.artist || common.artists) || fallback();
    case "album_artist":
      return normalizeValue(common.albumartist || common.albumartists) || fallback();
    case "album":
      return normalizeValue(common.album) || fallback();
    case "track":
      return formatPosition(common.track?.no ?? null, common.track?.of ?? null) || fallback();
    case "track_number":
      return formatPositiveNumber(common.track?.no ?? null) || fallback();
    case "track_count":
      return formatPositiveNumber(common.track?.of ?? null) || fallback();
    case "disc":
      return formatPosition(common.disk?.no ?? null, common.disk?.of ?? null) || fallback();
    case "disc_number":
      return formatPositiveNumber(common.disk?.no ?? null) || fallback();
    case "disc_count":
      return formatPositiveNumber(common.disk?.of ?? null) || fallback();
    case "date":
      return normalizeReleaseDate(common.date || (common.year ? String(common.year) : null)) || normalizeReleaseDate(fallback());
    case "original_date":
      return (
        normalizeReleaseDate(common.originaldate || (common.originalyear ? String(common.originalyear) : null)) ||
        normalizeReleaseDate(
          getLookupValue(lookup, [
            tag.ffmpegKey,
            ...(tag.aliases || []),
            "original date",
            "originaldate",
            "original_date",
            "----:com.apple.itunes:original date",
            "tdor",
            "tory",
          ])
        )
      );
    case "genre": {
      const genreVal = Array.isArray(common.genre)
        ? common.genre.map((g: any) => String(g).trim()).filter(Boolean).join(" / ")
        : common.genre;
      return (
        normalizeValue(genreVal) ||
        getLookupValue(lookup, [tag.ffmpegKey, ...(tag.aliases || []), "genre", "genres", "©gen", "tcon"])
      );
    }
    case "barcode":
      return (
        normalizeValue(common.barcode) ||
        getLookupValue(lookup, [
          tag.ffmpegKey,
          ...(tag.aliases || []),
          "barcode",
          "----:com.apple.itunes:barcode",
          "txxx:barcode",
          "upc",
        ])
      );
    case "label": {
      const labelVal = Array.isArray(common.label) ? common.label[0] : common.label;
      return (
        normalizeValue(labelVal) ||
        getLookupValue(lookup, [
          tag.ffmpegKey,
          ...(tag.aliases || []),
          "label",
          "publisher",
          "organization",
          "----:com.apple.itunes:label",
          "tpub",
        ])
      );
    }
    case "media_format":
      return (
        normalizeValue(common.media) ||
        getLookupValue(lookup, [
          tag.ffmpegKey,
          ...(tag.aliases || []),
          "media",
          "media_format",
          "----:com.apple.itunes:media",
          "tmed",
        ])
      );
    case "comment": {
      const commentVal = Array.isArray(common.comment)
        ? (typeof common.comment[0] === "object" ? common.comment[0]?.text : common.comment[0])
        : common.comment;
      return (
        normalizeValue(commentVal) ||
        getLookupValue(lookup, [
          tag.ffmpegKey,
          ...(tag.aliases || []),
          "comment",
          "description",
          "©cmt",
          "wm/description",
        ])
      );
    }
    case "itunesadvisory": {
      const advisoryVal = common.itunesadvisory ?? common.rating;
      return (
        normalizeValue(advisoryVal) ||
        getLookupValue(lookup, [
          tag.ffmpegKey,
          ...(tag.aliases || []),
          "itunesadvisory",
          "rtng",
          "rating",
          "----:com.apple.itunes:itunesadvisory",
          "----:com.apple.itunes:rtng",
          "txxx:itunesadvisory",
          "wm/contentadvisoryrating",
        ])
      );
    }
    case "replaygain_track_gain": {
      const gainVal = common.replaygain_track_gain;
      let formattedGain: string | null = null;
      if (typeof gainVal === "object" && gainVal !== null && typeof (gainVal as any).dB === "number") {
        formattedGain = `${(gainVal as any).dB} dB`;
      } else if (typeof gainVal === "number") {
        formattedGain = `${gainVal} dB`;
      } else if (typeof gainVal === "string") {
        formattedGain = gainVal;
      }
      return (
        formattedGain ||
        getLookupValue(lookup, [
          tag.ffmpegKey,
          ...(tag.aliases || []),
          "replaygain_track_gain",
          "txxx:replaygain_track_gain",
          "----:com.apple.itunes:replaygain_track_gain",
          "wm/replaygaintrackgain",
        ])
      );
    }
    case "replaygain_track_peak": {
      const peakVal = common.replaygain_track_peak;
      let formattedPeak: string | null = null;
      if (typeof peakVal === "object" && peakVal !== null && typeof (peakVal as any).ratio === "number") {
        formattedPeak = String((peakVal as any).ratio);
      } else if (typeof peakVal === "number") {
        formattedPeak = String(peakVal);
      } else if (typeof peakVal === "string") {
        formattedPeak = peakVal;
      }
      return (
        formattedPeak ||
        getLookupValue(lookup, [
          tag.ffmpegKey,
          ...(tag.aliases || []),
          "replaygain_track_peak",
          "txxx:replaygain_track_peak",
          "----:com.apple.itunes:replaygain_track_peak",
          "wm/replaygaintrackpeak",
        ])
      );
    }
    case "release_country":
      return normalizeValue(common.releasecountry) || fallback();
    case "release_status": {
      const statusVal = common.releasestatus ? String(common.releasestatus).toLowerCase() : null;
      return statusVal || (fallback() ? fallback()!.toLowerCase() : null);
    }
    case "musicbrainz_recordingid":
      if (Object.keys(metadata.native || {}).some(format => format.startsWith("ID3v2"))) {
        return normalizeValue(common.musicbrainz_recordingid);
      }
      return normalizeValue(common.musicbrainz_recordingid) || fallback();
    case "musicbrainz_albumid":
      return normalizeValue(common.musicbrainz_albumid) || fallback();
    case "musicbrainz_artistid":
      return normalizeValue(common.musicbrainz_artistid) || fallback();
    case "musicbrainz_albumartistid":
      return normalizeValue(common.musicbrainz_albumartistid) || fallback();
    case "musicbrainz_releasegroupid":
      return normalizeValue(common.musicbrainz_releasegroupid) || fallback();
    case "musicbrainz_releasetrackid":
      return normalizeValue(common.musicbrainz_releasetrackid) || fallback();
    case "isrc":
      return normalizeValue(common.isrc) || fallback();
    case "copyright":
      return normalizeValue(common.copyright) || fallback();
    default:
      return fallback();
  }
}

/**
 * ReplayGain measured from the file itself (TrackFiles). Unlike provider
 * values, 0.00 dB and a 1.0 peak are real measurements, not placeholders.
 */
function measuredReplayGain(row: Pick<RetagTrackRow,
  "file_replaygain_track_gain" | "file_replaygain_track_peak" | "file_replaygain_album_gain" | "file_replaygain_album_peak">) {
  const gain = (value: number | null) => (value == null || !Number.isFinite(value) ? null : `${value >= 0 ? "+" : ""}${value.toFixed(2)} dB`);
  const peak = (value: number | null) => (value == null || !Number.isFinite(value) || value < 0 ? null : value.toFixed(6));
  return {
    trackGain: gain(row.file_replaygain_track_gain),
    trackPeak: peak(row.file_replaygain_track_peak),
    albumGain: gain(row.file_replaygain_album_gain),
    albumPeak: peak(row.file_replaygain_album_peak),
  };
}

/** Album ReplayGain from another tool: stale once the track gain is not ours. */
function albumReplayGainRemovals(): ManagedTag[] {
  return [
    { key: "replaygain_album_gain", label: "ReplayGain Album Gain", ffmpegKey: "REPLAYGAIN_ALBUM_GAIN", targetValue: "", aliases: ["replaygain_album_gain", "txxx:replaygain_album_gain", "----:com.apple.itunes:replaygain_album_gain", "wm/replaygainalbumgain"] },
    { key: "replaygain_album_peak", label: "ReplayGain Album Peak", ffmpegKey: "REPLAYGAIN_ALBUM_PEAK", targetValue: "", aliases: ["replaygain_album_peak", "txxx:replaygain_album_peak", "----:com.apple.itunes:replaygain_album_peak", "wm/replaygainalbumpeak"] },
  ];
}

function albumFolderKey(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? normalized : normalized.slice(0, index);
}

export class AudioTagService {
  private static buildScope(options: RetagScopeOptions = {}): {
    where: string[];
    params: Array<string | number>;
  } {
    const where: string[] = ["lf.file_type = 'track'"];
    const params: Array<string | number> = [];

    const artistIds = Array.from(new Set([
      ...(Array.isArray(options.artistIds) ? options.artistIds : []),
      ...(options.artistId ? [options.artistId] : []),
    ].map((id) => String(id).trim()).filter(Boolean)));
    if (artistIds.length > 0) {
      // Public artist identity is the MusicBrainz MBID; TrackFiles stores the
      // internal ArtistMetadata FK. Accept either form at this boundary so the
      // artist page, Library selection bar, API, and command worker share one
      // scope contract.
      where.push(`lf.artist_metadata_id IN (
        SELECT artist.id
        FROM ArtistMetadata artist
        WHERE artist.id IN ${SQL_JSON_LIST}
           OR artist.mbid IN ${SQL_JSON_LIST}
      )`);
      params.push(jsonList(artistIds), jsonList(artistIds));
    }
    const editionTarget = options.releaseMbid
      ? String(options.releaseMbid).trim()
      : (options.editionId != null ? String(options.editionId).trim() : null);

    if (editionTarget) {
      where.push(`(
        lf.album_edition_id = ?
        OR lf.canonical_release_mbid = ?
        OR lf.album_edition_id IN (
          SELECT ed.id FROM AlbumEditions ed WHERE ed.id = ? OR ed.mbid = ?
        )
      )`);
      params.push(editionTarget, editionTarget, editionTarget, editionTarget);
    } else if (options.albumId) {
      const albumTarget = String(options.albumId).trim();
      where.push(`(
        lf.release_group_id = ?
        OR lf.canonical_release_group_mbid = ?
        OR lf.canonical_release_mbid = ?
        OR lf.album_edition_id IN (
          SELECT ed.id FROM AlbumEditions ed WHERE ed.release_group_id = ?
          UNION
          SELECT ed.id FROM AlbumEditions ed
          JOIN Albums alb ON alb.id = ed.release_group_id
          WHERE alb.mbid = ?
          UNION
          SELECT ed.id FROM AlbumEditions ed WHERE ed.mbid = ?
        )
      )`);
      params.push(albumTarget, albumTarget, albumTarget, albumTarget, albumTarget, albumTarget);
    }

    return { where, params };
  }

  static getTrackFileIds(options: RetagScopeOptions = {}): number[] {
    const { where, params } = this.buildScope(options);
    return (db.prepare(`
      SELECT lf.id
      FROM TrackFiles lf
      WHERE ${where.join(" AND ")}
      ORDER BY lf.artist_metadata_id, lf.release_group_id, lf.album_edition_id, lf.id
    `).all(...params) as Array<{ id: number }>).map((row) => row.id);
  }

  /**
   * Files whose stored retag stamp still matches the catalogue and the file
   * on disk. The first pass stamps them; a later pass does not open them.
   */
  static getRetagWorkIds(options: RetagScopeOptions = {}): number[] {
    const ids = this.getTrackFileIds(options);
    if (ids.length === 0) return ids;
    const stamped = db.prepare(`
      SELECT id FROM TrackFiles
      WHERE (managed_tag_fingerprint IS NOT NULL OR file_hash LIKE 'retag:v1:%')
        AND file_size IS NOT NULL
        AND modified_at IS NOT NULL
        AND id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(ids)) as Array<{ id: number }>;
    if (stamped.length === 0) return ids;
    const config = getConfigSection("metadata") as MetadataConfig;
    const quality = getConfigSection("quality");
    const clean = new Set<number>();
    for (const row of this.getTrackRowsByIds(stamped.map((item) => item.id))) {
      if (this.retagStampMatches(row, config, quality)) clean.add(row.id);
    }
    return ids.filter((id) => !clean.has(id));
  }

  private static retagFingerprint(config: MetadataConfig, quality: QualityConfig, tags: ManagedTag[], row: RetagTrackRow): string {
    return `retag:v1:${createHash("sha256").update(JSON.stringify({
      tagStandard: TAG_STANDARD_ID,
      albumArtistMode: resolveAlbumArtistMode(config),
      policy: config.write_audio_tags_policy ?? "no",
      scrub: config.scrub_audio_tags === true,
      replaygain: config.embed_replaygain !== false,
      lyrics: quality.embed_lyrics === true,
      cover: quality.embed_cover === true,
      coverResolution: quality.embed_cover === true ? config.album_cover_resolution : null,
      coverProfile: quality.embed_cover === true ? EMBEDDED_AUDIO_COVER_PROFILE : null,
      coverHashes: quality.embed_cover === true ? row.cover_hashes : null,
      tags: tags.map((tag) => [tag.key, tag.targetValue]),
    })).digest("hex")}`;
  }

  /**
   * Desired managed tags from the catalogue row only. No stat, no lyric
   * sidecar, no file open. The hash includes the scrub flag, so turning scrub
   * on reopens files once. A stored `retag:v1:` stamp matches when it was
   * written without sidecar lyric text; stamps that included a sidecar, or
   * that predate the scrub flag, open once and are then stored again.
   */
  static desiredManagedFingerprints(ids: number[]): Map<number, string> {
    const config = getConfigSection("metadata") as MetadataConfig;
    const quality = getConfigSection("quality");
    const fingerprints = new Map<number, string>();
    for (const row of this.getTrackRowsByIds(ids)) {
      fingerprints.set(row.id, this.retagFingerprint(config, quality, this.buildDesiredTags(row, config), row));
    }
    return fingerprints;
  }

  /** Files whose stored fingerprint already equals the desired managed tags. */
  static unchangedManagedFiles(ids: number[]): Map<number, string> {
    const config = getConfigSection("metadata") as MetadataConfig;
    const quality = getConfigSection("quality");
    const matched = new Map<number, string>();
    for (const row of this.getTrackRowsByIds(ids)) {
      const fingerprint = this.retagFingerprint(config, quality, this.buildDesiredTags(row, config), row);
      const stored = row.managed_tag_fingerprint
        ?? (row.file_hash?.startsWith("retag:v1:") ? row.file_hash : null);
      if (stored === fingerprint) matched.set(row.id, fingerprint);
    }
    return matched;
  }

  /**
   * The next album in path order that this command has not planned. The
   * caller inserts that album and can start it before the rest of the scope
   * is planned. Files that sort behind the cursor wait for the next command.
   */
  static nextScopeAlbum(
    commandId: number,
    generation: number,
    options: RetagScopeOptions,
    includeVideo: boolean,
    afterPath?: string,
  ): { folder: string; ids: number[]; lastFilePath?: string } | null {
    const scope = this.buildScope(options);
    if (includeVideo) scope.where[0] = "lf.file_type IN ('track', 'video')";
    const where = scope.where.join(" AND ");
    const cursorPath = afterPath ?? (db.prepare(`
      SELECT done.file_path AS file_path
      FROM CommandFileWork work
      CROSS JOIN TrackFiles done ON done.id = work.track_file_id
      WHERE work.command_id = ? AND work.generation = ?
      ORDER BY work.ordinal DESC
      LIMIT 1
    `).get(commandId, generation) as { file_path: string } | undefined)?.file_path ?? "";
    const first = db.prepare(`
      SELECT lf.file_path AS file_path
      FROM TrackFiles lf
      WHERE ${where}
        AND lf.file_path > ?
        AND NOT EXISTS (
          SELECT 1 FROM CommandFileWork work
          WHERE work.command_id = ? AND work.generation = ? AND work.track_file_id = lf.id
        )
      ORDER BY lf.file_path
      LIMIT 1
    `).get(...scope.params, cursorPath, commandId, generation) as { file_path: string } | undefined;
    if (!first?.file_path) return null;
    const folder = albumFolderKey(first.file_path);
    const column = comparablePathColumnSql("lf.file_path");
    const below = directorySqlPrefixBounds(folder);
    const rows = db.prepare(`
      SELECT lf.id AS id, lf.file_path AS file_path
      FROM TrackFiles lf
      WHERE ${where}
        ${below ? `AND ${column} >= ? AND ${column} < ?` : ""}
        AND NOT EXISTS (
          SELECT 1 FROM CommandFileWork work
          WHERE work.command_id = ? AND work.generation = ? AND work.track_file_id = lf.id
        )
      ORDER BY lf.file_path
    `).all(...scope.params, ...(below ? [below.lower, below.upper] : []), commandId, generation) as Array<{ id: number; file_path: string }>;
    const albumRows = rows.filter(row => albumFolderKey(row.file_path) === folder);
    if (albumRows.length === 0) return null;
    return {
      folder,
      ids: albumRows.map(row => row.id),
      lastFilePath: albumRows[albumRows.length - 1].file_path,
    };
  }

  private static managedStampEquals(row: RetagTrackRow, fingerprint: string): boolean {
    return row.managed_tag_fingerprint === fingerprint || row.file_hash === fingerprint;
  }

  private static retagStampMatches(row: RetagTrackRow, config: MetadataConfig, quality: QualityConfig): boolean {
    return this.managedStampEquals(row, this.retagFingerprint(config, quality, this.buildDesiredTags(row, config), row));
  }

  static getAffectedArtistIds(options: RetagScopeOptions & { ids?: number[] }): string[] {
    if (options.ids?.length) {
      const uniqueIds = Array.from(
        new Set(options.ids.map(Number).filter((id) => Number.isInteger(id))),
      ).sort((a, b) => a - b);
      if (uniqueIds.length === 0) return [];
      return (db.prepare(`
        SELECT COALESCE(artist.mbid, CAST(artist.id AS TEXT)) AS artist_id
        FROM (
          SELECT DISTINCT lf.artist_metadata_id
          FROM json_each(?) je
          JOIN TrackFiles lf ON lf.id = CAST(je.value AS INTEGER)
        ) affected
        JOIN ArtistMetadata artist ON artist.id = affected.artist_metadata_id
      `).all(JSON.stringify(uniqueIds)) as Array<{ artist_id: string }>).map(row => row.artist_id);
    }
    const scope = this.buildScope(options);
    return (db.prepare(`
      SELECT DISTINCT COALESCE(artist.mbid, CAST(artist.id AS TEXT)) AS artist_id
      FROM TrackFiles lf JOIN ArtistMetadata artist ON artist.id = lf.artist_metadata_id
      WHERE ${scope.where.join(' AND ')}
    `).all(...scope.params) as Array<{ artist_id: string }>).map(row => row.artist_id);
  }

  private static attachRelationshipCredits(rows: RetagTrackRow[]): RetagTrackRow[] {
    if (rows.length === 0) return rows;
    const trackCreditsById = MusicBrainzArtistCreditService.getTrackArtistCreditsMap(
      rows.map((row) => row.canonical_track_row_id),
    );
    const missingRecordingIds: Array<number | null | undefined> = [];
    for (const row of rows) {
      const trackId = row.canonical_track_row_id;
      if (!(trackId != null && (trackCreditsById.get(trackId)?.length ?? 0) > 0)) {
        missingRecordingIds.push(row.canonical_recording_row_id);
      }
    }
    const recordingCreditsById = MusicBrainzArtistCreditService.getRecordingArtistCreditsMap(missingRecordingIds);

    const fallbackMbids = new Set<string>();
    for (const row of rows) {
      const trackParts = row.canonical_track_row_id != null ? trackCreditsById.get(row.canonical_track_row_id) : undefined;
      const recordingParts = row.canonical_recording_row_id != null ? recordingCreditsById.get(row.canonical_recording_row_id) : undefined;
      if ((trackParts?.length ?? 0) > 0 || (recordingParts?.length ?? 0) > 0) continue;
      for (const part of parseRecordingCreditParts(row.recording_data)) {
        if (part.artistMbid) fallbackMbids.add(part.artistMbid);
      }
      const ownerMbid = String(row.artist_mbid || "").trim();
      if (ownerMbid) fallbackMbids.add(ownerMbid);
    }

    const fallbackArtistIdentities = new Map<string, { name: string; sortName: string | null }>();
    if (fallbackMbids.size > 0) {
      const mbids = Array.from(fallbackMbids);
      const found = db.prepare(
        `SELECT mbid, name, sort_name FROM ArtistMetadata WHERE mbid IN ${SQL_JSON_LIST}`,
      ).all(jsonList(mbids)) as Array<{ mbid: string; name: string | null; sort_name: string | null }>;
      for (const artist of found) {
        const name = String(artist.name || "").trim();
        if (!name) continue;
        fallbackArtistIdentities.set(artist.mbid, {
          name,
          sortName: String(artist.sort_name || "").trim() || null,
        });
      }
    }

    const snapshot = loadCreditSnapshot(
      db,
      rows.map((row) => row.canonical_recording_mbid),
      rows.map((row) => row.canonical_release_mbid),
    );
    return rows.map((row) => {
      const canonical_track_credits = row.canonical_track_row_id != null
        ? trackCreditsById.get(row.canonical_track_row_id) ?? []
        : [];
      const canonical_recording_credits = row.canonical_recording_row_id != null
        ? recordingCreditsById.get(row.canonical_recording_row_id) ?? []
        : [];
      const base: RetagTrackRow = {
        ...row,
        canonical_track_credits,
        canonical_recording_credits,
        fallback_artist_identities: fallbackArtistIdentities,
      };
      if (!snapshot || snapshot.known.size === 0) return base;
      const recording = String(row.canonical_recording_mbid || "").trim().toLowerCase();
      const release = String(row.canonical_release_mbid || "").trim().toLowerCase();
      if (!recording || !snapshot.known.has(recording)) return base;
      const works = snapshot.works.filter((work) => work.recordingMbid === recording);
      const workIds = new Set(works.map((work) => work.workMbid));
      const credits = snapshot.credits.filter((credit) =>
        (credit.scope === "recording" && credit.entityMbid === recording)
        || (credit.scope === "release" && credit.entityMbid === release)
        || (credit.scope === "work" && workIds.has(credit.entityMbid)));
      return {
        ...base,
        relationship_credits_known: true,
        relationship_credits: credits,
        recording_works: works,
      };
    });
  }

  private static buildTrackRowsSql(
    whereClause: string,
    fromClause = "TrackFiles lf",
  ): string {
    return `
      SELECT
        lf.id,
        lf.artist_metadata_id,
        COALESCE(lf.release_group_id, canonical_release.release_group_id, canonical_group.id) AS album_id,
        lf.provider_id AS media_id,
        lf.file_path,
        lf.relative_path,
        lf.library_root,
        lf.extension,
        lf.library_slot,
        lf.quality AS file_quality,
        lf.codec AS file_codec,
        lf.channels AS file_channels,
        COALESCE(lf.provider, provider_track.provider) AS file_provider,
        lf.provider_entity_type AS file_provider_entity_type,
        COALESCE(lf.provider_id, provider_track.provider_id) AS file_provider_id,
        lf.fingerprint AS file_fingerprint,
        lf.acoustid_id AS file_acoustid_id,
        lf.fingerprint_duration AS file_fingerprint_duration,
        lf.file_hash AS file_hash,
        lf.managed_tag_fingerprint AS managed_tag_fingerprint,
        lf.file_size AS file_size,
        lf.modified_at AS file_modified_at,
        artist.name AS primary_artist_name,
        COALESCE(canonical_track.title, canonical_recording.title) AS media_title,
        NULL AS media_version,
        COALESCE(
          CASE WHEN canonical_track.length_ms IS NOT NULL THEN ROUND(canonical_track.length_ms / 1000.0) END,
          CASE WHEN canonical_recording.length_ms IS NOT NULL THEN ROUND(canonical_recording.length_ms / 1000.0) END
        ) AS media_duration,
        canonical_release.date AS media_release_date,
        canonical_track.position AS media_track_number,
        canonical_track.medium_position AS media_volume_number,
        CASE WHEN json_valid(canonical_recording.isrcs)
          THEN (SELECT group_concat(value, '; ') FROM json_each(canonical_recording.isrcs))
          ELSE NULLIF(canonical_recording.isrcs, '') END AS media_isrc,
        COALESCE(
          canonical_recording.copyright,
          provider_track.copyright,
          provider_album.copyright
        ) AS media_copyright,
        provider_track.replay_gain AS media_replay_gain,
        provider_track.peak AS media_peak,
        lf.replaygain_track_gain AS file_replaygain_track_gain,
        lf.replaygain_track_peak AS file_replaygain_track_peak,
        lf.replaygain_album_gain AS file_replaygain_album_gain,
        lf.replaygain_album_peak AS file_replaygain_album_peak,
        provider_track.musical_key AS media_musical_key,
        COALESCE(NULLIF(TRIM(canonical_release.title), ''), canonical_group.title) AS album_title,
        NULL AS album_version,
        canonical_release.date AS album_release_date,
        canonical_release.media_count AS album_num_volumes,
        canonical_release.barcode AS album_upc,
        COALESCE(canonical_group.genres, artist.genres) AS album_genres,
        canonical_group.first_release_date AS album_original_date,
        COALESCE(
          (SELECT MAX(COALESCE(
            NULLIF(TRIM(json_extract(medium.value, '$.format')), ''),
            NULLIF(TRIM(json_extract(medium.value, '$.Format')), '')
          )) FROM json_each(CASE WHEN json_valid(canonical_release.media) THEN canonical_release.media ELSE '[]' END) medium
          WHERE COALESCE(
            json_extract(medium.value, '$.position'),
            json_extract(medium.value, '$.Position'),
            CAST(medium.key AS INTEGER) + 1
          ) = COALESCE(canonical_track.medium_position, 1)
          HAVING COUNT(*) = 1),
          'Digital Media'
        ) AS media_format,
        canonical_release.label AS album_label,
        canonical_release.catalog_numbers AS album_catalog_numbers,
        canonical_release.asin AS album_asin,
        canonical_release.script AS album_script,
        canonical_release.language AS album_language,
        (SELECT MAX(COALESCE(
          NULLIF(TRIM(json_extract(subtitle.value, '$.Name')), ''),
          NULLIF(TRIM(json_extract(subtitle.value, '$.name')), ''),
          NULLIF(TRIM(json_extract(subtitle.value, '$.title')), ''),
          NULLIF(TRIM(json_extract(subtitle.value, '$.Title')), '')
        )) FROM json_each(CASE WHEN json_valid(canonical_release.media) THEN canonical_release.media ELSE '[]' END) subtitle
        WHERE COALESCE(
          json_extract(subtitle.value, '$.position'),
          json_extract(subtitle.value, '$.Position'),
          CAST(subtitle.key AS INTEGER) + 1
        ) = COALESCE(canonical_track.medium_position, 1)
        HAVING COUNT(*) = 1) AS disc_subtitle,
        COALESCE(
          canonical_group.review_text,
          canonical_group.overview
        ) AS album_review_text,
        (SELECT group_concat(cover.content_hash) FROM ArtworkSources cover
          WHERE cover.cover_type = 'cover'
            AND (cover.cover_entity, cover.entity_id) IN (
              VALUES ('Edition', canonical_release.mbid), ('Album', canonical_group.mbid)
            )) AS cover_hashes,
        canonical_recording.credits AS media_credits,
        COALESCE(lf.canonical_recording_mbid, canonical_recording.mbid) AS media_mbid,
        lf.acoustid_id AS media_acoustid_id,
        lf.fingerprint AS media_acoustid_fingerprint,
        lf.fingerprint_duration AS media_fingerprint_duration,
        provider_track.explicit AS media_explicit,
        COALESCE(lf.canonical_release_mbid, canonical_release.mbid) AS album_mbid,
        COALESCE(lf.canonical_release_group_mbid, canonical_group.mbid) AS album_mb_release_group_id,
        lf.canonical_release_group_mbid AS canonical_release_group_mbid,
        provider_album.provider_id AS album_provider_id,
        COALESCE(lf.canonical_artist_mbid, canonical_recording.artist_mbid, canonical_group.artist_mbid, artist.mbid) AS artist_mbid,
        canonical_release.status AS release_status,
        canonical_release.country AS release_country,
        canonical_group.primary_type AS release_primary_type,
        canonical_group.secondary_types AS release_secondary_types,
        COALESCE(lf.canonical_release_mbid, canonical_release.mbid) AS canonical_release_mbid,
        COALESCE(lf.canonical_track_mbid, canonical_track.mbid) AS canonical_track_mbid,
        COALESCE(lf.canonical_recording_mbid, canonical_recording.mbid) AS canonical_recording_mbid,
        canonical_track.id AS canonical_track_row_id,
        canonical_recording.id AS canonical_recording_row_id,
        canonical_recording.artist_credit AS recording_artist_credit,
        canonical_recording.credits AS recording_data
      FROM ${fromClause}
      JOIN ArtistMetadata artist ON artist.id = lf.artist_metadata_id
      LEFT JOIN Tracks canonical_track
        ON canonical_track.id = lf.track_id
        OR (lf.track_id IS NULL AND canonical_track.mbid = lf.canonical_track_mbid)
      LEFT JOIN AlbumEditions canonical_release
        ON canonical_release.id = lf.album_edition_id
        OR (lf.album_edition_id IS NULL AND canonical_release.mbid = lf.canonical_release_mbid)
      LEFT JOIN Albums canonical_group
        ON canonical_group.id = COALESCE(lf.release_group_id, canonical_release.release_group_id)
        OR (lf.release_group_id IS NULL AND canonical_group.mbid = lf.canonical_release_group_mbid)
      LEFT JOIN Recordings canonical_recording
        ON canonical_recording.id = COALESCE(lf.recording_id, canonical_track.recording_id)
        OR (
          lf.recording_id IS NULL
          AND canonical_track.recording_id IS NULL
          AND canonical_recording.mbid = lf.canonical_recording_mbid
        )
      LEFT JOIN ProviderItems provider_track
        ON provider_track.id = COALESCE(
          lf.provider_item_id,
          (
            SELECT candidate.id
            FROM ProviderItems candidate
            WHERE candidate.entity_type = 'track'
              AND CASE WHEN lf.provider_entity_type = 'track' THEN lf.provider_id END IS NOT NULL
              AND candidate.provider_id = lf.provider_id
              AND lf.provider IS NOT NULL
              AND candidate.provider = lf.provider
            LIMIT 1
          )
        )
      LEFT JOIN ProviderItems provider_album
        ON provider_album.id = (
          SELECT pem.provider_edition_item_id
          FROM ProviderEditionMembers pem
          JOIN ProviderItems edition_item ON edition_item.id = pem.provider_edition_item_id
            AND edition_item.provider = provider_track.provider
            AND edition_item.entity_type = 'release'
          WHERE pem.member_item_id = provider_track.id
            AND (canonical_release.id IS NULL OR EXISTS (
              SELECT 1 FROM ProviderEditionMatches edition_match
              WHERE edition_match.provider_edition_item_id = pem.provider_edition_item_id
                AND edition_match.edition_id = canonical_release.id
                AND edition_match.match_state = 'accepted'
            ))
          GROUP BY pem.member_item_id
          HAVING COUNT(DISTINCT pem.provider_edition_item_id) = 1
        )
      WHERE ${whereClause}
        AND (canonical_track.mbid IS NOT NULL OR canonical_recording.mbid IS NOT NULL OR lf.canonical_track_mbid IS NOT NULL OR lf.canonical_recording_mbid IS NOT NULL OR provider_track.provider_id IS NOT NULL OR lf.provider_id IS NOT NULL)
      GROUP BY lf.id
      ORDER BY lf.artist_metadata_id, canonical_group.mbid, COALESCE(canonical_track.medium_position, 1), COALESCE(canonical_track.position, 0), lf.id
    `;
  }

  private static getTrackRowsByIds(ids: number[]): RetagTrackRow[] {
    if (ids.length === 0) {
      return [];
    }

    return this.attachRelationshipCredits(
      db.prepare(this.buildTrackRowsSql(`lf.id IN ${SQL_JSON_LIST}`)).all(jsonList(ids)) as RetagTrackRow[],
    );
  }

  private static getStagedTrackRow(item: StagedAudioTagInput, syntheticId: number): RetagTrackRow | null {
    const catalogIds = db.prepare(`
      SELECT
        (SELECT id FROM Albums WHERE mbid = ?) AS release_group_id,
        (SELECT id FROM AlbumEditions WHERE mbid = ?) AS album_edition_id,
        (SELECT id FROM Tracks WHERE mbid = ?) AS track_id,
        (SELECT id FROM Recordings WHERE mbid = ?) AS recording_id,
        (SELECT id FROM ProviderItems WHERE provider = ? AND entity_type = ? AND provider_id = ? LIMIT 1) AS provider_item_id
    `).get(
      item.releaseGroupMbid ?? null,
      item.releaseMbid ?? null,
      item.trackMbid ?? null,
      item.recordingMbid ?? null,
      item.provider ?? null,
      item.providerEntityType ?? "track",
      item.providerId ?? null,
    ) as {
      release_group_id: number | null;
      album_edition_id: number | null;
      track_id: number | null;
      recording_id: number | null;
      provider_item_id: number | null;
    };

    const extension = path.extname(item.stagedPath).replace(".", "");
    const relativePath = path.relative(item.libraryRoot, item.destPath);
    const stat = fs.existsSync(item.stagedPath) ? fs.statSync(item.stagedPath) : null;
    const sql = `
      WITH staged_lf AS (
        SELECT
          ? AS id,
          ? AS artist_metadata_id,
          ? AS release_group_id,
          ? AS album_edition_id,
          ? AS track_id,
          ? AS recording_id,
          ? AS provider_item_id,
          ? AS file_path,
          ? AS relative_path,
          ? AS library_root,
          ? AS extension,
          ? AS library_slot,
          ? AS quality,
          ? AS codec,
          ? AS channels,
          ? AS provider,
          ? AS provider_entity_type,
          ? AS provider_id,
          NULL AS fingerprint,
          NULL AS acoustid_id,
          NULL AS fingerprint_duration,
          NULL AS file_hash,
          NULL AS managed_tag_fingerprint,
          ? AS file_size,
          ? AS modified_at,
          ? AS replaygain_track_gain,
          ? AS replaygain_track_peak,
          ? AS replaygain_album_gain,
          ? AS replaygain_album_peak,
          ? AS canonical_artist_mbid,
          ? AS canonical_release_group_mbid,
          ? AS canonical_release_mbid,
          ? AS canonical_track_mbid,
          ? AS canonical_recording_mbid
      )
      ${this.buildTrackRowsSql("1 = 1", "staged_lf lf")}
    `;
    const rows = db.prepare(sql).all(
      syntheticId,
      item.artistMetadataId,
      catalogIds.release_group_id,
      catalogIds.album_edition_id,
      catalogIds.track_id,
      catalogIds.recording_id,
      catalogIds.provider_item_id,
      item.destPath,
      relativePath,
      item.libraryRoot,
      extension,
      item.librarySlot ?? null,
      item.quality ?? null,
      item.codec ?? null,
      item.channels ?? null,
      item.provider ?? null,
      item.providerEntityType ?? "track",
      item.providerId ?? null,
      stat?.size ?? null,
      stat ? stat.mtime.toISOString() : null,
      item.replayGain?.trackGain ?? null,
      item.replayGain?.trackPeak ?? null,
      item.replayGain?.albumGain ?? null,
      item.replayGain?.albumPeak ?? null,
      item.artistMbid ?? null,
      item.releaseGroupMbid ?? null,
      item.releaseMbid ?? null,
      item.trackMbid ?? null,
      item.recordingMbid ?? null,
    ) as RetagTrackRow[];
    if (rows.length === 0) return null;
    return this.attachRelationshipCredits(rows)[0] ?? null;
  }

  /**
   * Finalize audio tags, embedded cover art, ReplayGain tags, and sibling
   * lyrics directly on staged files BEFORE the final rename into the library.
   * Returns each file's resulting `managed_tag_fingerprint` so the follow-up
   * import/retag pass skips already-finalized files without rewriting them.
   */
  static async applyToStagedFiles(
    items: StagedAudioTagInput[],
  ): Promise<Map<string, StagedAudioTagResult>> {
    const results = new Map<string, StagedAudioTagResult>();
    if (items.length === 0) return results;

    const config = getConfigSection("metadata") as MetadataConfig;
    const quality = getConfigSection("quality");
    if (!isAudioTagMaintenanceEnabled(config, quality)) {
      return results;
    }

    const embeddedCoverContext: EmbeddedCoverContext = {
      byAlbum: new Map(),
      temporaryDirectories: [],
      warnings: [],
      repair: true,
    };

    try {
      await mapStagedFiles(items, async (item, index) => {
        if (!fs.existsSync(item.stagedPath)) return;

        const row = this.getStagedTrackRow(item, -(index + 1));
        if (!row) return;

        const desiredTagsArr = this.buildDesiredTags(row, config);
        const fingerprint = this.retagFingerprint(config, quality, desiredTagsArr, row);

        if (quality.embed_lyrics) {
          const lyrics = await resolveLyricsForRetagRow(row, item.stagedPath);
          const lyricTag = buildEmbeddedLyricsManagedTag(lyrics);
          if (lyricTag) desiredTagsArr.push(lyricTag);
        }

        const removals = this.buildRowManagedTagRemovals(row, config, desiredTagsArr);
        const stagedRowForEval: RetagTrackRow = {
          ...row,
          file_path: item.stagedPath,
          relative_path: null,
          library_root: path.dirname(item.stagedPath),
        };
        try {
          const preview = await this.evaluateRow(stagedRowForEval, config, {
            desiredTags: desiredTagsArr,
            removals,
            embeddedCoverContext,
            skipCover: true,
          });
          let combinedCover: string | null = null;
          if (quality.embed_cover !== false) {
            const coverPath = item.coverPath && fs.existsSync(item.coverPath)
              ? await prepareStagedEmbeddedCover(item.coverPath, config, item.stagedPath, embeddedCoverContext)
                ?? await resolvePreferredEmbeddedCover(row, config, item.stagedPath, embeddedCoverContext)
              : await resolvePreferredEmbeddedCover(row, config, item.stagedPath, embeddedCoverContext);
            if (coverPath && !shouldSkipCoverEmbed(await compareEmbeddedAudioCover(item.stagedPath, coverPath, { coverPrepared: true }))) {
              combinedCover = coverPath;
            }
          }
          if (!preview.missing && preview.changes.length === 0 && !combinedCover) {
            results.set(item.stagedPath, {
              stagedPath: item.stagedPath,
              managedTagFingerprint: fingerprint,
              retagged: false,
              skipped: true,
            });
            return;
          }

          if (shouldSkipEmbeddedAudioTagWrite(row)) {
            results.set(item.stagedPath, {
              stagedPath: item.stagedPath,
              managedTagFingerprint: null,
              retagged: false,
              skipped: false,
              error: `${row.extension || "file"} cannot store Picard multi-value tags`,
            });
            return;
          }

          const desiredTags = this.buildAudioTagWriteMap(desiredTagsArr, row.extension);
          const removalKeys = preview.removalKeys ?? this.buildAudioTagRemovalKeys(removals, row.extension);

          const write = await writeMetadataWithCover(item.stagedPath, desiredTags, removalKeys, combinedCover, { coverPrepared: true });
          if (!write.success) {
            results.set(item.stagedPath, {
              stagedPath: item.stagedPath,
              managedTagFingerprint: null,
              retagged: false,
              skipped: false,
              error: write.error || "Metadata write failed",
            });
            return;
          }

          if (!write.coverEmbedded && combinedCover) {
            const embedded = await embedAudioCover(item.stagedPath, combinedCover, { coverPrepared: true });
            if (!embedded) {
              results.set(item.stagedPath, {
                stagedPath: item.stagedPath,
                managedTagFingerprint: null,
                retagged: false,
                skipped: false,
                error: "Embedded cover write failed",
              });
              return;
            }
          }

          results.set(item.stagedPath, {
            stagedPath: item.stagedPath,
            managedTagFingerprint: fingerprint,
            retagged: true,
            skipped: false,
          });
        } catch (error) {
          results.set(item.stagedPath, {
            stagedPath: item.stagedPath,
            managedTagFingerprint: null,
            retagged: false,
            skipped: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    } finally {
      for (const tempDir of embeddedCoverContext.temporaryDirectories) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    }

    return results;
  }

  /**
   * The track's artist credit, most specific source first:
   *  1. the published MusicBrainz track credit (TrackArtistCredits, synced
   *     from the catalogue before tags are planned);
   *  2. the recording credit (RecordingArtistCredits / Recordings.credits);
   *  3. the owning artist alone (no MusicBrainz track, or a catalogue that
   *     exposes no per-track credit).
   */
  private static getTrackArtistCreditParts(row: RetagTrackRow): TrackArtistCreditPart[] {
    if (row.canonical_track_credits && row.canonical_track_credits.length > 0) {
      return row.canonical_track_credits;
    }

    if (row.canonical_recording_credits && row.canonical_recording_credits.length > 0) {
      return row.canonical_recording_credits;
    }

    const identities = row.fallback_artist_identities;
    const recordingCredit = parseRecordingCreditParts(row.recording_data).map((part) => {
      const artist = part.artistMbid ? identities?.get(part.artistMbid) : undefined;
      return {
        ...part,
        artistName: artist?.name || part.artistName || part.creditedName,
        artistSortName: artist?.sortName ?? part.artistSortName ?? null,
      };
    });
    if (recordingCredit.length > 0) {
      return recordingCredit;
    }

    const ownerMbid = String(row.artist_mbid || "").trim();
    const owner = ownerMbid ? identities?.get(ownerMbid) : undefined;
    const ownerName = owner?.name || String(row.primary_artist_name || "").trim();
    if (!ownerName) return [];
    return [{
      artistMbid: ownerMbid,
      artistName: ownerName,
      artistSortName: owner?.sortName ?? null,
      creditedName: ownerName,
      joinPhrase: "",
    }];
  }

  private static getTrackArtistTagPlan(row: RetagTrackRow): TrackArtistTagPlan {
    const fallbackArtistName = String(row.primary_artist_name || "").trim() || "Unknown Artist";
    const parts = translateTrackArtistCreditParts(this.getTrackArtistCreditParts(row), getArtistNameTranslationOptions());
    return planTrackArtistTags(parts, fallbackArtistName);
  }

  /**
   * Album-artist roster. `name` is ArtistMetadata.name (Plex/Jellyfin ALBUMARTIST).
   * `credit` is the release credited-as string. `joinPhrase` and `sortName`
   * follow that same credit so Picard mode can print "A & B".
   */
  private static getAlbumArtistRoster(row: RetagTrackRow, fallbackArtistName: string): Array<{
    name: string;
    credit: string;
    mbid: string;
    joinPhrase: string;
    sortName: string | null;
  }> {
    const queries: Array<[string, string | null | undefined]> = [
      [`SELECT artist.name AS name,
          artist.sort_name AS sort_name,
          COALESCE(NULLIF(credit.credited_name, ''), artist.name) AS credit,
          credit.join_phrase AS join_phrase,
          artist.mbid AS mbid
        FROM ReleaseArtistCredits credit
        JOIN AlbumEditions edition ON edition.id = credit.edition_id
        JOIN ArtistMetadata artist ON artist.id = credit.artist_id
        WHERE edition.mbid = ?
        ORDER BY credit.ordinal`, row.album_mbid],
      [`SELECT artist.name AS name,
          artist.sort_name AS sort_name,
          COALESCE(NULLIF(credit.credited_name, ''), artist.name) AS credit,
          credit.join_phrase AS join_phrase,
          artist.mbid AS mbid
        FROM ReleaseGroupArtistCredits credit
        JOIN Albums release_group ON release_group.id = credit.release_group_id
        JOIN ArtistMetadata artist ON artist.id = credit.artist_id
        WHERE release_group.mbid = ?
        ORDER BY credit.ordinal ASC`, row.album_mb_release_group_id],
      [`SELECT artist.name AS name,
          artist.sort_name AS sort_name,
          COALESCE(NULLIF(aa.credited_name, ''), artist.name) AS credit,
          aa.join_phrase AS join_phrase,
          artist.mbid AS mbid
        FROM AlbumArtists aa
        JOIN ArtistMetadata artist ON artist.mbid = aa.artist_mbid
        WHERE aa.release_group_mbid = ?
        ORDER BY aa.ord ASC`, row.album_mb_release_group_id],
    ];
    const mapCredit = (credit: { name?: string | null; credit?: string | null; mbid?: string | null; join_phrase?: string | null; sort_name?: string | null }) => ({
      name: String(credit.name || "").trim(),
      credit: String(credit.credit || credit.name || "").trim(),
      mbid: String(credit.mbid || "").trim(),
      joinPhrase: String(credit.join_phrase ?? ""),
      sortName: String(credit.sort_name || "").trim() || null,
    });
    for (const [sql, id] of queries) {
      if (!id) continue;
      const credits = db.prepare(sql).all(id) as Array<{ name?: string | null; credit?: string | null; mbid?: string | null; join_phrase?: string | null; sort_name?: string | null }>;
      const roster = credits.map(mapCredit).filter((credit) => credit.name || credit.credit);
      if (roster.length > 0) return roster;
    }

    if (row.artist_mbid) {
      const artistRow = db.prepare(`
        SELECT name, mbid, sort_name
        FROM ArtistMetadata
        WHERE mbid = ?
        LIMIT 1
      `).get(row.artist_mbid) as { name?: string | null; mbid?: string | null; sort_name?: string | null } | undefined;
      const artistName = String(artistRow?.name || "").trim();
      if (artistName) {
        return [{
          name: artistName,
          credit: artistName,
          mbid: String(artistRow?.mbid || row.artist_mbid),
          joinPhrase: "",
          sortName: String(artistRow?.sort_name || "").trim() || null,
        }];
      }
    }

    return [{
      name: fallbackArtistName,
      credit: fallbackArtistName,
      mbid: String(row.artist_mbid || ""),
      joinPhrase: "",
      sortName: null,
    }];
  }

  /** Sort tags for this row. Album-artist sort follows the active album-artist mode. */
  private static getSortNames(row: RetagTrackRow, mode: AlbumArtistMode): { artistSort: string | null; albumArtistSort: string | null } {
    return {
      artistSort: this.getTrackArtistTagPlan(row).artistSort,
      albumArtistSort: this.getAlbumArtistTagPlan(row, String(row.primary_artist_name || "").trim() || "Unknown Artist", mode).albumArtistSort,
    };
  }

  private static getAlbumArtistTagPlan(row: RetagTrackRow, fallbackArtistName: string, mode: AlbumArtistMode): AlbumArtistTagPlan {
    const ownerMbid = row.artist_mbid ? String(row.artist_mbid) : null;
    const ownerRow = ownerMbid
      ? db.prepare("SELECT name, sort_name FROM ArtistMetadata WHERE mbid = ? LIMIT 1").get(ownerMbid) as { name?: string | null; sort_name?: string | null } | undefined
      : undefined;
    const translation = getArtistNameTranslationOptions();
    const roster = this.getAlbumArtistRoster(row, fallbackArtistName).map((credit) => {
      const translated = translateStoredArtistName(credit.mbid, credit.name, credit.sortName, translation);
      if (!translated.translated) return credit;
      return {
        ...credit,
        name: translated.name,
        sortName: translated.sortName,
        credit: credit.credit === credit.name ? translated.name : credit.credit,
      };
    });
    const ownerName = String(ownerRow?.name || "").trim() || null;
    const translatedOwner = ownerName && ownerMbid
      ? translateStoredArtistName(ownerMbid, ownerName, String(ownerRow?.sort_name || "").trim() || null, translation)
      : null;
    return planAlbumArtistTags({
      creditNames: roster.map((credit) => credit.credit),
      artistNames: roster.map((credit) => credit.name),
      creditMbids: roster.map((credit) => credit.mbid),
      joinPhrases: roster.map((credit) => credit.joinPhrase),
      sortNames: roster.map((credit) => credit.sortName),
      ownerMbid,
      ownerName: translatedOwner?.name || ownerName,
      mode,
      fallbackName: fallbackArtistName,
    });
  }

  private static getTrackCountForDisc(albumId: number | null, volumeNumber: number, canonicalReleaseMbid?: string | null): number | null {
    if (canonicalReleaseMbid) {
      const canonicalRow = db.prepare(`
        SELECT COUNT(*) AS count
        FROM Tracks
        WHERE release_mbid = ?
          AND COALESCE(medium_position, 1) = ?
      `).get(canonicalReleaseMbid, volumeNumber) as { count?: number } | undefined;
      const canonicalCount = Number(canonicalRow?.count || 0);
      if (canonicalCount > 0) {
        return canonicalCount;
      }
    }

    return null;
  }

  static buildAudioTagWriteMap(tags: ManagedTag[], extension?: string): Record<string, string> {
    const output: Record<string, string> = {};
    const rawExtension = String(extension || "").toLowerCase().trim();
    // TrackFiles stores extensions without a leading dot while direct callers
    // generally pass path.extname(). Normalize both shapes so MP4/M4A freeform
    // atoms, ID3 frames, and the APE safety guard use the intended mapping.
    const ext = rawExtension && !rawExtension.startsWith(".") ? `.${rawExtension}` : rawExtension;

    // .opus is Ogg-container Vorbis comments, same scheme as FLAC/OGG
    // (matches Xiph tag-type handling, which covers Opus identically).
    const isFlac = [".flac", ".ogg", ".oga", ".opus"].includes(ext);
    // WAV and classic AIFF store the same ID3v2 frames as MP3/AAC.
    const isId3 = [".mp3", ".aac", ".wav", ".aif", ".aiff"].includes(ext);
    const isM4a = [".m4a", ".mp4", ".m4v"].includes(ext);
    const isWma = ext === ".wma";
    const isApe = ext === ".ape";

    const flacMap: Record<string, string> = {
      lyrics: "LYRICS",
      title: "TITLE",
      artist: "ARTIST",
      album_artist: "ALBUMARTIST",
      album: "ALBUM",
      track: "track",
      track_number: "TRACKNUMBER",
      track_count: "TRACKTOTAL",
      disc: "disc",
      disc_number: "DISCNUMBER",
      disc_count: "DISCTOTAL",
      date: "DATE",
      original_date: "ORIGINALDATE",
      media_format: "MEDIA",
      genre: "GENRE",
      comment: "COMMENT",
      itunesadvisory: "ITUNESADVISORY",
      replaygain_track_gain: "REPLAYGAIN_TRACK_GAIN",
      replaygain_track_peak: "REPLAYGAIN_TRACK_PEAK",
      replaygain_album_gain: "REPLAYGAIN_ALBUM_GAIN",
      replaygain_album_peak: "REPLAYGAIN_ALBUM_PEAK",
      isrc: "ISRC",
      copyright: "COPYRIGHT",
      barcode: "BARCODE",
      label: "LABEL",
      provider_url: "PROVIDER_URL",
      musicbrainz_recordingid: "MUSICBRAINZ_TRACKID",
      musicbrainz_albumid: "MUSICBRAINZ_ALBUMID",
      musicbrainz_artistid: "MUSICBRAINZ_ARTISTID",
      musicbrainz_albumartistid: "MUSICBRAINZ_ALBUMARTISTID",
      musicbrainz_releasegroupid: "MUSICBRAINZ_RELEASEGROUPID",
      musicbrainz_releasetrackid: "MUSICBRAINZ_RELEASETRACKID",
      acoustid_id: "ACOUSTID_ID",
      acoustid_fingerprint: "ACOUSTID_FINGERPRINT",
      release_country: "RELEASECOUNTRY",
      release_status: "RELEASESTATUS",
      release_type: "RELEASETYPE",
      initialkey: "INITIALKEY",
      artist_sort: "ARTISTSORT",
      album_artist_sort: "ALBUMARTISTSORT",
      composer_sort: "COMPOSERSORT",
      composer: "COMPOSER",
      lyricist: "LYRICIST",
      writer: "WRITER",
      arranger: "ARRANGER",
      conductor: "CONDUCTOR",
      remixer: "REMIXER",
      producer: "PRODUCER",
      engineer: "ENGINEER",
      mixer: "MIXER",
      djmixer: "DJMIXER",
      performer: "PERFORMER",
      work: "WORK",
      musicbrainz_workid: "MUSICBRAINZ_WORKID",
      musicbrainz_composerid: "MUSICBRAINZ_COMPOSERID",
      director: "DIRECTOR",
      compilation: "COMPILATION",
      catalog_number: "CATALOGNUMBER",
      asin: "ASIN",
      script: "SCRIPT",
      language: "LANGUAGE",
      disc_subtitle: "DISCSUBTITLE",
      original_year: "ORIGINALYEAR",
      legacy_itunesadvisory: "ITUNESADVISORY",
      album_artist_mbids: "DISCOGENIUS_ALBUMARTIST_MBIDS",
      legacy_release_time: "RELEASETIME",
    };

    const mp3Map: Record<string, string> = {
      lyrics: "lyrics-eng",
      title: "title",
      artist: "artist",
      album_artist: "album_artist",
      album: "album",
      track: "track",
      track_number: "TXXX:Track Number",
      track_count: "TXXX:Track Count",
      disc: "disc",
      disc_number: "TXXX:Disc Number",
      disc_count: "TXXX:Disc Count",
      date: "date",
      original_date: "TDOR",
      media_format: "TMED",
      genre: "genre",
      comment: "comment",
      itunesadvisory: "TXXX:ITUNESADVISORY",
      replaygain_track_gain: "TXXX:REPLAYGAIN_TRACK_GAIN",
      replaygain_track_peak: "TXXX:REPLAYGAIN_TRACK_PEAK",
      replaygain_album_gain: "TXXX:REPLAYGAIN_ALBUM_GAIN",
      replaygain_album_peak: "TXXX:REPLAYGAIN_ALBUM_PEAK",
      isrc: "isrc",
      copyright: "copyright",
      barcode: "TXXX:BARCODE",
      label: "publisher",
      provider_url: "TXXX:PROVIDER_URL",
      musicbrainz_recordingid: "UFID:http://musicbrainz.org",
      musicbrainz_albumid: "TXXX:MusicBrainz Album Id",
      musicbrainz_artistid: "TXXX:MusicBrainz Artist Id",
      musicbrainz_albumartistid: "TXXX:MusicBrainz Album Artist Id",
      musicbrainz_releasegroupid: "TXXX:MusicBrainz Release Group Id",
      musicbrainz_releasetrackid: "TXXX:MusicBrainz Release Track Id",
      acoustid_id: "TXXX:Acoustid Id",
      acoustid_fingerprint: "TXXX:Acoustid Fingerprint",
      release_country: "TXXX:MusicBrainz Album Release Country",
      release_status: "TXXX:MusicBrainz Album Status",
      release_type: "TXXX:MusicBrainz Album Type",
      initialkey: "TKEY",
      artist_sort: "TSOP",
      album_artist_sort: "TSO2",
      composer_sort: "TSOC",
      composer: "TCOM",
      lyricist: "TEXT",
      writer: "TXXX:Writer",
      conductor: "TPE3",
      remixer: "TPE4",
      performer: "TMCL",
      involved_people: "TIPL",
      work: "TXXX:WORK",
      musicbrainz_workid: "TXXX:MusicBrainz Work Id",
      musicbrainz_composerid: "TXXX:MusicBrainz Composer Id",
      director: "TXXX:DIRECTOR",
      compilation: "TCMP",
      catalog_number: "TXXX:CATALOGNUMBER",
      asin: "TXXX:ASIN",
      script: "TXXX:SCRIPT",
      language: "TLAN",
      disc_subtitle: "TSST",
      original_year: "TXXX:originalyear",
      legacy_itunesadvisory: "TXXX:ITUNESADVISORY",
      album_artist_mbids: "TXXX:DISCOGENIUS_ALBUMARTIST_MBIDS",
      legacy_release_time: "TXXX:RELEASETIME",
      legacy_track_number: "TXXX:Track Number",
      legacy_track_count: "TXXX:Track Count",
      legacy_disc_number: "TXXX:Disc Number",
      legacy_disc_count: "TXXX:Disc Count",
    };

    const m4aMap: Record<string, string> = {
      media_kind: "stik",
      lyrics: "lyrics-eng",
      title: "title",
      artist: "artist",
      album_artist: "album_artist",
      album: "album",
      track: "track",
      track_number: "----:com.apple.iTunes:Track Number",
      track_count: "----:com.apple.iTunes:Track Count",
      disc: "disc",
      disc_number: "----:com.apple.iTunes:Disc Number",
      disc_count: "----:com.apple.iTunes:Disc Count",
      date: "date",
      original_date: "----:com.apple.iTunes:originaldate",
      media_format: "----:com.apple.iTunes:MEDIA",
      genre: "genre",
      comment: "©cmt",
      itunesadvisory: "rtng",
      replaygain_track_gain: "----:com.apple.iTunes:REPLAYGAIN_TRACK_GAIN",
      replaygain_track_peak: "----:com.apple.iTunes:REPLAYGAIN_TRACK_PEAK",
      replaygain_album_gain: "----:com.apple.iTunes:REPLAYGAIN_ALBUM_GAIN",
      replaygain_album_peak: "----:com.apple.iTunes:REPLAYGAIN_ALBUM_PEAK",
      isrc: "isrc",
      copyright: "copyright",
      barcode: "----:com.apple.iTunes:BARCODE",
      label: "----:com.apple.iTunes:LABEL",
      provider_url: "----:com.apple.iTunes:PROVIDER_URL",
      musicbrainz_recordingid: "----:com.apple.iTunes:MusicBrainz Track Id",
      musicbrainz_albumid: "----:com.apple.iTunes:MusicBrainz Album Id",
      musicbrainz_artistid: "----:com.apple.iTunes:MusicBrainz Artist Id",
      musicbrainz_albumartistid: "----:com.apple.iTunes:MusicBrainz Album Artist Id",
      musicbrainz_releasegroupid: "----:com.apple.iTunes:MusicBrainz Release Group Id",
      musicbrainz_releasetrackid: "----:com.apple.iTunes:MusicBrainz Release Track Id",
      acoustid_id: "----:com.apple.iTunes:Acoustid Id",
      acoustid_fingerprint: "----:com.apple.iTunes:Acoustid Fingerprint",
      release_country: "----:com.apple.iTunes:MusicBrainz Album Release Country",
      release_status: "----:com.apple.iTunes:MusicBrainz Album Status",
      release_type: "----:com.apple.iTunes:MusicBrainz Album Type",
      initialkey: "----:com.apple.iTunes:initialkey",
      artist_sort: "soar",
      album_artist_sort: "soaa",
      composer_sort: "soco",
      composer: "\u00a9wrt",
      lyricist: "----:com.apple.iTunes:LYRICIST",
      writer: "----:com.apple.iTunes:writer",
      arranger: "----:com.apple.iTunes:arranger",
      conductor: "----:com.apple.iTunes:CONDUCTOR",
      remixer: "----:com.apple.iTunes:REMIXER",
      producer: "----:com.apple.iTunes:PRODUCER",
      engineer: "----:com.apple.iTunes:ENGINEER",
      mixer: "----:com.apple.iTunes:MIXER",
      djmixer: "----:com.apple.iTunes:DJMIXER",
      work: "\u00a9wrk",
      musicbrainz_workid: "----:com.apple.iTunes:MusicBrainz Work Id",
      musicbrainz_composerid: "----:com.apple.iTunes:MusicBrainz Composer Id",
      director: "\u00a9dir",
      compilation: "cpil",
      catalog_number: "----:com.apple.iTunes:CATALOGNUMBER",
      asin: "----:com.apple.iTunes:ASIN",
      script: "----:com.apple.iTunes:SCRIPT",
      language: "----:com.apple.iTunes:LANGUAGE",
      disc_subtitle: "----:com.apple.iTunes:DISCSUBTITLE",
      original_year: "----:com.apple.iTunes:originalyear",
      legacy_itunesadvisory: "----:com.apple.iTunes:ITUNESADVISORY",
      album_artist_mbids: "----:com.apple.iTunes:DISCOGENIUS_ALBUMARTIST_MBIDS",
      legacy_track_number: "----:com.apple.iTunes:Track Number",
      legacy_track_count: "----:com.apple.iTunes:Track Count",
      legacy_disc_number: "----:com.apple.iTunes:Disc Number",
      legacy_disc_count: "----:com.apple.iTunes:Disc Count",
      legacy_album_sort: "soal",
      legacy_title_sort: "sonm",
      legacy_composer_sort: "soco",
      legacy_publisher: "\u00a9pub",
      legacy_release_time: "----:com.apple.iTunes:RELEASETIME",
    };

    // ASF/WMA descriptor names:
    // standard fields use the "WM/" namespace, MusicBrainz identifiers use
    // the separate "MusicBrainz/" namespace for ASF.
    const wmaMap: Record<string, string> = {
      lyrics: "WM/Lyrics",
      title: "title",
      artist: "artist",
      album_artist: "WM/AlbumArtist",
      album: "album",
      track: "track",
      track_number: "WM/TrackNumber",
      track_count: "WM/TrackCount",
      disc: "disc",
      disc_number: "WM/PartOfSet",
      disc_count: "WM/DiscCount",
      date: "WM/Year",
      original_date: "WM/OriginalReleaseTime",
      media_format: "WM/Media",
      genre: "WM/Genre",
      comment: "Description",
      itunesadvisory: "WM/ContentAdvisoryRating",
      replaygain_track_gain: "WM/ReplayGainTrackGain",
      replaygain_track_peak: "WM/ReplayGainTrackPeak",
      replaygain_album_gain: "WM/ReplayGainAlbumGain",
      replaygain_album_peak: "WM/ReplayGainAlbumPeak",
      isrc: "WM/ISRC",
      copyright: "copyright",
      barcode: "WM/Barcode",
      label: "WM/Publisher",
      provider_url: "WM/PROVIDER_URL",
      musicbrainz_recordingid: "MusicBrainz/Track Id",
      musicbrainz_albumid: "MusicBrainz/Album Id",
      musicbrainz_artistid: "MusicBrainz/Artist Id",
      musicbrainz_albumartistid: "MusicBrainz/Album Artist Id",
      musicbrainz_releasegroupid: "MusicBrainz/Release Group Id",
      musicbrainz_releasetrackid: "MusicBrainz/Release Track Id",
      acoustid_id: "Acoustid/Id",
      acoustid_fingerprint: "Acoustid/Fingerprint",
      release_country: "MusicBrainz/Album Release Country",
      release_status: "MusicBrainz/Album Status",
      release_type: "MusicBrainz/Album Type",
      initialkey: "WM/InitialKey",
    };

    // APE (Monkey's Audio) uses APEv2 tags, nearly identical field naming to
    // Xiph/Vorbis mapping (same MUSICBRAINZ_* field names).
    const apeMap: Record<string, string> = {
      ...flacMap,
      album_artist: "Album Artist",
      copyright: "Copyright",
      isrc: "ISRC",
    };

    const getFormatKey = (tag: ManagedTag): string => {
      if (isFlac) {
        return flacMap[tag.key] || tag.ffmpegKey.toUpperCase();
      }
      if (isId3) {
        const mapped = mp3Map[tag.key];
        if (mapped) return mapped;
        if (tag.ffmpegKey.toUpperCase().startsWith("TXXX:")) return tag.ffmpegKey;
        const standardId3Keys = new Set(["title", "artist", "album_artist", "album", "track", "disc", "date", "genre", "comment", "isrc", "copyright"]);
        if (standardId3Keys.has(tag.key)) {
          return tag.ffmpegKey;
        }
        return `TXXX:${tag.ffmpegKey}`;
      }
      if (isM4a) {
        const mapped = m4aMap[tag.key];
        if (mapped) return mapped;
        if (tag.ffmpegKey.startsWith("----:com.apple.iTunes:")) return tag.ffmpegKey;
        const standardMp4Keys = new Set(["title", "artist", "album_artist", "album", "track", "disc", "date", "genre", "comment", "isrc", "copyright"]);
        if (standardMp4Keys.has(tag.key)) {
          return tag.ffmpegKey;
        }
        return `----:com.apple.iTunes:${tag.ffmpegKey}`;
      }
      if (isWma) {
        return wmaMap[tag.key] || `MusicBrainz/${tag.ffmpegKey}`;
      }
      if (isApe) {
        return apeMap[tag.key] || tag.ffmpegKey.toUpperCase();
      }
      return tag.ffmpegKey;
    };

    for (const tag of tags) {
      const value = tag.key === "lyrics"
        ? tag.targetValue.replace(/\r\n?/gu, "\n").trim()
        : normalizeComparableValue(tag.targetValue);
      if (!value) {
        continue;
      }

      // Vorbis already has TRACKNUMBER/TRACKTOTAL. The combined `track`/`disc`
      // keys exist for MP4 trkn/disk atoms; writing them as extra FLAC fields
      // leaves leftover TRACK=1/12 next to TRACKNUMBER and makes retag diffs.
      if (isFlac && (tag.key === "track" || tag.key === "disc")) {
        continue;
      }
      // Explicit content is the MP4 rtng atom. Vorbis/ID3 TXXX:ITUNESADVISORY
      // is removed, not written.
      if (tag.key === "itunesadvisory" && !isM4a) {
        continue;
      }
      // Picard does not write performer tags to MP4.
      if (tag.key === "performer" && isM4a) {
        continue;
      }
      // ID3 TRCK/TPOS and MP4 trkn/disk already contain number and total.
      if ((isId3 || isM4a) && ["track_number", "track_count", "disc_number", "disc_count"].includes(tag.key)) continue;

      const formatKey = getFormatKey(tag);
      output[formatKey] = value;

      // Picard/Vorbis aliases (MUSICBRAINZ_ALBUMTYPE, TOTALTRACKS, …) belong on
      // FLAC/Ogg and on the extension-less ffmpeg fallback. MP3/M4A already map
      // through format-specific frames/atoms; extra raw aliases are not valid there.
      if (isFlac || !extension) {
        for (const alias of tag.writeAliases || []) {
          const key = String(alias || "").trim();
          if (key) {
            output[key] = value;
          }
        }
      }
    }

    return output;
  }

  static buildAudioTagRemovalKeys(tags: ManagedTag[], extension?: string): string[] {
    const mappedKeys = Object.keys(this.buildAudioTagWriteMap(
      tags.map((tag) => ({ ...tag, targetValue: "__remove__" })),
      extension,
    ));
    // Releases prior to 2.3.3 passed database extensions without a leading
    // dot, causing generic ffmpeg keys to be written into MP4/M4A files rather
    // than their mapped freeform atoms. Remove both shapes during repair.
    const legacyKeys = tags.flatMap((tag) => [tag.ffmpegKey, ...(tag.aliases || [])]);
    return Array.from(new Set([...mappedKeys, ...legacyKeys].map((key) => key.trim()).filter(Boolean)));
  }

  static buildManagedTagRemovals(config: MetadataConfig): ManagedTag[] {
    const removals: ManagedTag[] = [
      {
        key: "legacy_upc",
        label: "Legacy UPC",
        ffmpegKey: "UPC",
        targetValue: "",
        aliases: ["upc"],
      },
      {
        key: "legacy_ean",
        label: "Legacy EAN",
        ffmpegKey: "EAN",
        targetValue: "",
        aliases: ["ean"],
      },
    ];

    if (config.embed_replaygain === false) {
      removals.push(
        {
          key: "replaygain_track_gain",
          label: "ReplayGain Track Gain",
          ffmpegKey: "REPLAYGAIN_TRACK_GAIN",
          targetValue: "",
          aliases: ["replaygain_track_gain"],
        },
        {
          key: "replaygain_track_peak",
          label: "ReplayGain Track Peak",
          ffmpegKey: "REPLAYGAIN_TRACK_PEAK",
          targetValue: "",
          aliases: ["replaygain_track_peak"],
        },
        ...albumReplayGainRemovals(),
      );
    }
    return removals;
  }

  private static buildRowManagedTagRemovals(row: RetagTrackRow, config: MetadataConfig, desiredTags: ManagedTag[]): ManagedTag[] {
    const removals = this.buildManagedTagRemovals(config);
    const remove = (key: string, label: string, ffmpegKey: string): void => {
      removals.push({ key, label, ffmpegKey, targetValue: "" });
    };
    // Non-standard duplicates of TRCK/TPOS/trkn/disk written by older releases.
    remove("legacy_track_number", "Legacy Track Number", "TXXX:Track Number");
    remove("legacy_track_count", "Legacy Track Count", "TXXX:Track Count");
    remove("legacy_disc_number", "Legacy Disc Number", "TXXX:Disc Number");
    remove("legacy_disc_count", "Legacy Disc Count", "TXXX:Disc Count");
    // Picard writes soal only for an album sort name and sonm only for a title
    // sort name. MusicBrainz releases and recordings have no separate sort
    // title in this catalogue, and Apple's atoms often append edition text
    // ("… (Deluxe Edition)"). Strip both. soco is Picard's composersort, so it
    // is not in this list: a retag rewrites it from composer sort names.
    remove("legacy_album_sort", "Legacy Album Sort", "soal");
    remove("legacy_title_sort", "Legacy Title Sort", "sonm");
    // Picard writes the label as LABEL / TPUB, never the Apple ©pub atom.
    // Drop ©pub only when a MusicBrainz label is written, so a file with no
    // label keeps a publisher another tool stored.
    if (parseJsonStringList(row.album_label).length > 0) remove("legacy_publisher", "Legacy Publisher", "\u00a9pub");
    // Custom frames from earlier Discogenius releases. A retag deletes them
    // in every format. MP4 rtng is the itunesadvisory write key and is not
    // this removal.
    remove("acoustid_fingerprint", "AcoustID Fingerprint", "ACOUSTID_FINGERPRINT");
    if (row.relationship_credits_known) {
      removals.push(...relationshipCreditRemovalTags(row.extension));
    }
    remove("provider_url", "Provider URL", "PROVIDER_URL");
    remove("album_artist_mbids", "Legacy Album Artist MBIDs", "DISCOGENIUS_ALBUMARTIST_MBIDS");
    remove("legacy_itunesadvisory", "Legacy iTunes Advisory", "ITUNESADVISORY");
    remove("legacy_release_time", "Legacy Release Time", "RELEASETIME");
    if (row.file_provider && resolveTagPolicy(config) !== "no") {
      const written = new Set(desiredTags.map((tag) => tag.key));
      for (const [key, label, ffmpegKey] of PROVIDER_EDITION_TAGS) {
        if (!written.has(key)) remove(key, label, ffmpegKey);
      }
    }
    // Sort tags are written only from MusicBrainz sort names; otherwise drop
    // stale provider sort tags instead of leaving them inconsistent.
    const sortNames = this.getSortNames(row, resolveAlbumArtistMode(config));
    if (!sortNames.artistSort) remove("artist_sort", "Artist Sort", "ARTISTSORT");
    if (!sortNames.albumArtistSort) remove("album_artist_sort", "Album Artist Sort", "ALBUMARTISTSORT");
    if (config.embed_replaygain !== false && row.file_replaygain_track_gain != null) {
      // Our own measurement owns all four tags; a missing value is removed.
      const measured = measuredReplayGain(row);
      if (!measured.trackPeak) remove("replaygain_track_peak", "ReplayGain Track Peak", "REPLAYGAIN_TRACK_PEAK");
      if (!measured.albumGain) remove("replaygain_album_gain", "ReplayGain Album Gain", "REPLAYGAIN_ALBUM_GAIN");
      if (!measured.albumPeak) remove("replaygain_album_peak", "ReplayGain Album Peak", "REPLAYGAIN_ALBUM_PEAK");
    } else if (config.embed_replaygain !== false) {
      if (row.media_replay_gain === null || row.media_replay_gain === undefined) {
        removals.push({
          key: "replaygain_track_gain",
          label: "ReplayGain Track Gain",
          ffmpegKey: "REPLAYGAIN_TRACK_GAIN",
          targetValue: "",
          aliases: ["replaygain_track_gain"],
        });
      }
      if (row.media_peak === null || row.media_peak === undefined) {
        removals.push({
          key: "replaygain_track_peak",
          label: "ReplayGain Track Peak",
          ffmpegKey: "REPLAYGAIN_TRACK_PEAK",
          targetValue: "",
          aliases: ["replaygain_track_peak"],
        });
      }
      // No track gain written: a leftover album gain would disagree with it.
      if (row.media_replay_gain === null || row.media_replay_gain === undefined) {
        removals.push(...albumReplayGainRemovals());
      }
    }
    return removals;
  }

  static buildDesiredTagsForTrackFileIdsForTest(ids: number[], config: Partial<MetadataConfig> = {}): ManagedTag[] {
    const rows = this.getTrackRowsByIds(ids);
    if (rows.length === 0) {
      return [];
    }

    return this.buildDesiredTags(rows[0], {
      write_audio_tags_policy: "all_files",
      write_tidal_url: false,
      embed_replaygain: false,
      ...config,
    } as MetadataConfig);
  }

  static async readPreferredEmbeddedCoverForTest(canonicalReleaseMbid: string): Promise<Buffer | null> {
    const context: EmbeddedCoverContext = { byAlbum: new Map(), temporaryDirectories: [], warnings: [], repair: false };
    try {
      const coverPath = await resolvePreferredEmbeddedCover(
        { canonical_release_mbid: canonicalReleaseMbid } as RetagTrackRow,
        getConfigSection("metadata") as MetadataConfig,
        "",
        context,
      );
      return coverPath ? fs.readFileSync(coverPath) : null;
    } finally {
      for (const tempDir of context.temporaryDirectories) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  }

  private static buildDesiredTags(row: RetagTrackRow, config: MetadataConfig): ManagedTag[] {
    const fallbackArtistName = String(row.primary_artist_name || "").trim() || "Unknown Artist";
    const trackArtists = this.getTrackArtistTagPlan(row);
    const artistNames = trackArtists.artists;
    const artistCredit = trackArtists.artist;
    const artistMbids = trackArtists.artistMbids;
    const albumArtistPlan = this.getAlbumArtistTagPlan(row, fallbackArtistName, resolveAlbumArtistMode(config));
    const discNumber = Number(row.media_volume_number || 1);
    const discCount = Number(row.album_num_volumes || 1);
    const trackCount = this.getTrackCountForDisc(row.album_id, discNumber, row.canonical_release_mbid || row.album_mbid);
    const releaseDate = normalizeReleaseDate(row.media_release_date || row.album_release_date);

    // Resolve the MusicBrainz release track ID from the canonical Tracks table
    let releaseTrackMbid: string | null = row.canonical_track_mbid;
    if (!releaseTrackMbid && row.album_mbid && row.media_mbid) {
      const trackRows = db.prepare(`
        SELECT mbid FROM Tracks
        WHERE release_mbid = ?
          AND recording_mbid = ?
          AND medium_position = COALESCE(?, 1)
          AND position = COALESCE(?, 1)
      `).all(
        row.album_mbid,
        row.media_mbid,
        row.media_volume_number,
        row.media_track_number
      ) as Array<{ mbid: string }>;

      if (trackRows.length === 1) {
        releaseTrackMbid = trackRows[0].mbid;
      } else {
        const fallbackRows = db.prepare(`
          SELECT mbid FROM Tracks
          WHERE release_mbid = ? AND recording_mbid = ?
        `).all(row.album_mbid, row.media_mbid) as Array<{ mbid: string }>;
        if (fallbackRows.length === 1) {
          releaseTrackMbid = fallbackRows[0].mbid;
        }
      }
    }

    const tags: ManagedTag[] = [];

    if (resolveTagPolicy(config) !== "no") {
      tags.push(
        {
          key: "title",
          label: "Title",
          ffmpegKey: "title",
          targetValue: buildFullTitle(row.media_title, row.media_version),
        },
        {
          key: "artist",
          label: "Artist",
          ffmpegKey: "artist",
          targetValue: artistCredit,
        },
        {
          key: "artists",
          label: "Artists",
          ffmpegKey: "ARTISTS",
          targetValue: artistNames.join(MULTI_VALUE_SEPARATOR),
          aliases: ["artists"],
        },
        {
          key: "album_artist",
          label: "Album Artist",
          ffmpegKey: "album_artist",
          targetValue: albumArtistPlan.albumArtist,
        },
        {
          key: "album_artists",
          label: "Album Artists",
          ffmpegKey: "ALBUMARTISTS",
          targetValue: albumArtistPlan.creditNames.join(MULTI_VALUE_SEPARATOR),
          aliases: ["albumartists"],
        },
      );
      if (trackArtists.artistSort) {
        tags.push({ key: "artist_sort", label: "Artist Sort", ffmpegKey: "ARTISTSORT", targetValue: trackArtists.artistSort, aliases: ["artistsort", "tsop", "soar"] });
      }
      if (albumArtistPlan.albumArtistSort) {
        tags.push({ key: "album_artist_sort", label: "Album Artist Sort", ffmpegKey: "ALBUMARTISTSORT", targetValue: albumArtistPlan.albumArtistSort, aliases: ["albumartistsort", "tso2", "soaa"] });
      }
      if (albumArtistPlan.compilation) {
        tags.push({ key: "compilation", label: "Compilation", ffmpegKey: "COMPILATION", targetValue: "1", aliases: ["compilation", "tcmp", "cpil"] });
      }
      tags.push(
        {
          key: "album",
          label: "Album",
          ffmpegKey: "album",
          targetValue: buildFullTitle(row.album_title || "Unknown Album", row.album_version),
        },
      );

      // Edition counts do not identify this recording's occurrence. Keep the
      // file's position until a canonical track supplies its number and medium.
      if (formatPositiveNumber(row.media_track_number)) {
        const trackPosition = formatPosition(row.media_track_number, trackCount);
        if (trackPosition) {
          tags.push({
            key: "track",
            label: "Track",
            ffmpegKey: "track",
            targetValue: trackPosition,
          });
        }
        const trackNumber = formatPositiveNumber(row.media_track_number);
        if (trackNumber) {
          tags.push({
            key: "track_number",
            label: "Track Number",
            ffmpegKey: "TRACKNUMBER",
            targetValue: trackNumber,
            aliases: ["tracknumber"],
          });
        }
        const trackTotal = formatPositiveNumber(trackCount);
        if (trackTotal) {
          tags.push({
            key: "track_count",
            label: "Track Count",
            ffmpegKey: "TRACKTOTAL",
            targetValue: trackTotal,
            aliases: ["tracktotal", "totaltracks"],
            writeAliases: ["TOTALTRACKS"],
          });
        }

        const discPosition = formatPosition(discNumber, discCount);
        if (discPosition) {
          tags.push({
            key: "disc",
            label: "Disc",
            ffmpegKey: "disc",
            targetValue: discPosition,
          });
        }
        const discNumberValue = formatPositiveNumber(discNumber);
        if (discNumberValue) {
          tags.push({
            key: "disc_number",
            label: "Disc Number",
            ffmpegKey: "DISCNUMBER",
            targetValue: discNumberValue,
            aliases: ["discnumber"],
          });
        }
        const discTotal = formatPositiveNumber(discCount);
        if (discTotal) {
          tags.push({
            key: "disc_count",
            label: "Disc Count",
            ffmpegKey: "DISCTOTAL",
            targetValue: discTotal,
            aliases: ["disctotal", "totaldiscs"],
            writeAliases: ["TOTALDISCS"],
          });
        }

      }

      if (releaseDate) {
        tags.push({
          key: "date",
          label: "Date",
          ffmpegKey: "date",
          targetValue: releaseDate,
        });
      }

      const originalDate = String(row.album_original_date || "").trim();
      if (originalDate) {
        tags.push({
          key: "original_date",
          label: "Original Release Date",
          ffmpegKey: "original_date",
          targetValue: originalDate,
          aliases: [
            "originaldate",
            "original_date",
            "original year",
            "originalreleaseyear",
            "tdor",
            "tory",
            "original date",
          ],
        });
        const originalYear = /^(\d{4})/.exec(originalDate)?.[1];
        if (originalYear) {
          tags.push({
            key: "original_year",
            label: "Original Year",
            ffmpegKey: "ORIGINALYEAR",
            targetValue: originalYear,
            aliases: ["originalyear"],
          });
        }
      }

      const discSubtitle = String(row.disc_subtitle || "").trim();
      if (discSubtitle) {
        tags.push({
          key: "disc_subtitle",
          label: "Disc Subtitle",
          ffmpegKey: "DISCSUBTITLE",
          targetValue: discSubtitle,
          aliases: ["discsubtitle", "tsst"],
        });
      }

      const mediaFormat = String(row.media_format || "Digital Media").trim();
      if (mediaFormat) {
        tags.push({
          key: "media_format",
          label: "Media Format",
          ffmpegKey: "media_format",
          targetValue: mediaFormat,
          aliases: ["media_format", "media", "tmed", "Media Format"],
        });
      }

      const albumGenres = parseJsonStringList(row.album_genres);
      if (albumGenres.length > 0) {
        tags.push({
          key: "genre",
          label: "Genre",
          ffmpegKey: "genre",
          targetValue: albumGenres.join(MULTI_VALUE_SEPARATOR),
        });
      }

      if (row.media_isrc) {
        tags.push({
          key: "isrc",
          label: "ISRC",
          ffmpegKey: "isrc",
          targetValue: parseRecordingIsrcs(row.media_isrc).join('; '),
        });
      }

      if (row.media_copyright) {
        tags.push({
          key: "copyright",
          label: "Copyright",
          ffmpegKey: "copyright",
          targetValue: String(row.media_copyright),
        });
      }

      if (row.album_upc) {
        tags.push({
          key: "barcode",
          label: "Barcode",
          ffmpegKey: "BARCODE",
          targetValue: String(row.album_upc),
          aliases: ["barcode"],
        });
      }

      const albumLabels = parseJsonStringList(row.album_label);
      if (albumLabels.length > 0) {
        tags.push({
          key: "label",
          label: "Label",
          ffmpegKey: "LABEL",
          targetValue: albumLabels.join(MULTI_VALUE_SEPARATOR),
          aliases: ["publisher"],
        });
      }
      const catalogNumbers = parseJsonStringList(row.album_catalog_numbers);
      if (catalogNumbers.length > 0) {
        tags.push({
          key: "catalog_number",
          label: "Catalog Number",
          ffmpegKey: "CATALOGNUMBER",
          targetValue: catalogNumbers.join(MULTI_VALUE_SEPARATOR),
          aliases: ["catalognumber"],
        });
      }
      const asin = String(row.album_asin || "").trim();
      if (asin) {
        tags.push({ key: "asin", label: "ASIN", ffmpegKey: "ASIN", targetValue: asin, aliases: ["asin"] });
      }
      const script = String(row.album_script || "").trim();
      if (script) {
        tags.push({ key: "script", label: "Script", ffmpegKey: "SCRIPT", targetValue: script, aliases: ["script"] });
      }
      const language = String(row.album_language || "").trim();
      if (language) {
        tags.push({ key: "language", label: "Language", ffmpegKey: "LANGUAGE", targetValue: language, aliases: ["language", "tlan"] });
      }

      if (row.media_mbid) {
        tags.push({
          key: "musicbrainz_recordingid",
          label: "MusicBrainz Recording ID",
          ffmpegKey: "musicbrainz_recordingid",
          targetValue: String(row.media_mbid),
          aliases: [
            "musicbrainz_recordingid",
            "musicbrainzrecordingid",
            "musicbrainz recording id",
            "musicbrainz track id",
            "musicbrainz_trackid",
            "musicbrainztrackid",
            "MusicBrainz Track Id",
          ],
        });
      }

      if (row.album_mbid) {
        tags.push({
          key: "musicbrainz_albumid",
          label: "MusicBrainz Release ID",
          ffmpegKey: "musicbrainz_albumid",
          targetValue: String(row.album_mbid),
          aliases: [
            "musicbrainz_albumid",
            "musicbrainzalbumid",
            "musicbrainz album id",
            "MusicBrainz Album Id",
          ],
        });
      }

      if (albumArtistPlan.albumArtistMbids.length) {
        tags.push({
          key: "musicbrainz_albumartistid",
          label: "MusicBrainz Album Artist ID",
          ffmpegKey: "musicbrainz_albumartistid",
          targetValue: albumArtistPlan.albumArtistMbids.join("; "),
          aliases: [
            "musicbrainz_albumartistid",
            "musicbrainzalbumartistid",
            "musicbrainz album artist id",
            "MusicBrainz Album Artist Id",
          ],
        });
      }
      if (artistMbids.length) {
        tags.push({
          key: "musicbrainz_artistid",
          label: "MusicBrainz Artist ID",
          ffmpegKey: "musicbrainz_artistid",
          targetValue: artistMbids.join("; "),
          aliases: [
            "musicbrainz_artistid",
            "musicbrainzartistid",
            "musicbrainz artist id",
            "MusicBrainz Artist Id",
          ],
        });
      }

      if (row.album_mb_release_group_id) {
        tags.push({
          key: "musicbrainz_releasegroupid",
          label: "MusicBrainz Release Group ID",
          ffmpegKey: "musicbrainz_releasegroupid",
          targetValue: String(row.album_mb_release_group_id),
          aliases: [
            "musicbrainz_releasegroupid",
            "musicbrainzreleasegroupid",
            "musicbrainz release group id",
            "MusicBrainz Release Group Id",
          ],
        });
      }

      if (releaseTrackMbid) {
        tags.push({
          key: "musicbrainz_releasetrackid",
          label: "MusicBrainz Release Track ID",
          ffmpegKey: "MUSICBRAINZ_RELEASETRACKID",
          targetValue: String(releaseTrackMbid),
          aliases: [
            "musicbrainz_releasetrackid",
            "musicbrainzreleasetrackid",
            "musicbrainz release track id",
            "MusicBrainz Release Track Id",
          ],
        });
      }

      if (row.release_country) {
        const releaseCountry = formatReleaseCountryTag(row.release_country);
        if (releaseCountry) {
          tags.push({
            key: "release_country",
            label: "Release Country",
            ffmpegKey: "release_country",
            targetValue: releaseCountry,
            aliases: [
              "releasecountry",
              "release_country",
              "musicbrainz album release country",
              "MusicBrainz Album Release Country",
            ],
          });
        }
      }

      const musicalKey = String(row.media_musical_key || "").trim();
      if (musicalKey) {
        tags.push({
          key: "initialkey",
          label: "Initial Key",
          ffmpegKey: "INITIALKEY",
          targetValue: musicalKey,
          aliases: ["initialkey", "initial_key", "tkey", "key"],
        });
      }

      if (row.release_status) {
        tags.push({
          key: "release_status",
          label: "Release Status",
          ffmpegKey: "release_status",
          targetValue: String(row.release_status).toLowerCase(),
          aliases: [
            "releasestatus",
            "release_status",
            "musicbrainz album status",
            "MusicBrainz Album Status",
          ],
        });
      }

      const releaseType = formatReleaseTypeTag(row.release_primary_type, row.release_secondary_types);
      if (releaseType) {
        tags.push({
          key: "release_type",
          label: "Release Type",
          ffmpegKey: "release_type",
          targetValue: releaseType,
          aliases: [
            "releasetype",
            "release_type",
            "musicbrainz album type",
            "MusicBrainz Album Type",
            "musicbrainz_albumtype",
            "MUSICBRAINZ_ALBUMTYPE",
          ],
        });
      }

      // Picard default is save_acoustid_fingerprints = false. The id is the
      // portable AcoustID tag; the chromaprint stays in TrackFiles for matching.
      const acoustidId = String(row.media_acoustid_id || row.file_acoustid_id || "").trim();
      if (acoustidId) {
        tags.push({
          key: "acoustid_id",
          label: "AcoustID",
          ffmpegKey: "ACOUSTID_ID",
          targetValue: acoustidId,
          aliases: ["acoustid_id", "acoustid id", "Acoustid Id"],
        });
      }

      // Explicit content is the MP4 rtng atom. Other containers drop the old
      // TXXX/Vorbis ITUNESADVISORY field instead of writing a custom tag.
      const container = String(row.extension || "").toLowerCase().replace(/^\./, "");
      if ((container === "m4a" || container === "mp4") && row.media_explicit !== null && row.media_explicit !== undefined) {
        tags.push({
          key: "itunesadvisory",
          label: "iTunes Advisory",
          ffmpegKey: "ITUNESADVISORY",
          targetValue: Number(row.media_explicit) ? "1" : "0",
          aliases: ["itunesadvisory", "rtng", "rating"],
        });
      }

      if (config.embed_album_review && row.album_review_text) {
        const portableReviewText = cleanProviderText(row.album_review_text);
        const reviewText = portableReviewText.length > 4096
          ? portableReviewText.slice(0, 4093) + "..."
          : portableReviewText;
        tags.push({
          key: "comment",
          label: "Comment (Album Review)",
          ffmpegKey: "comment",
          targetValue: reviewText,
          aliases: ["comment", "\xa9cmt"],
        });
      }

    }

    if (config.embed_replaygain && row.file_replaygain_track_gain != null) {
      const measured = measuredReplayGain(row);
      const write = (key: string, label: string, ffmpegKey: string, value: string | null) => {
        if (value) tags.push({ key, label, ffmpegKey, targetValue: value, aliases: [key] });
      };
      write("replaygain_track_gain", "ReplayGain Track Gain", "REPLAYGAIN_TRACK_GAIN", measured.trackGain);
      write("replaygain_track_peak", "ReplayGain Track Peak", "REPLAYGAIN_TRACK_PEAK", measured.trackPeak);
      write("replaygain_album_gain", "ReplayGain Album Gain", "REPLAYGAIN_ALBUM_GAIN", measured.albumGain);
      write("replaygain_album_peak", "ReplayGain Album Peak", "REPLAYGAIN_ALBUM_PEAK", measured.albumPeak);
    } else if (config.embed_replaygain) {
      const replayGain = formatReplayGain(row.media_replay_gain);
      if (replayGain) {
        tags.push({
          key: "replaygain_track_gain",
          label: "ReplayGain Track Gain",
          ffmpegKey: "REPLAYGAIN_TRACK_GAIN",
          targetValue: replayGain,
          aliases: ["replaygain_track_gain"],
        });
      }

      const replayPeak = formatReplayPeak(row.media_peak);
      if (replayPeak) {
        tags.push({
          key: "replaygain_track_peak",
          label: "ReplayGain Track Peak",
          ffmpegKey: "REPLAYGAIN_TRACK_PEAK",
          targetValue: replayPeak,
          aliases: ["replaygain_track_peak"],
        });
      }
    }

    if (row.relationship_credits_known) {
      tags.push(...relationshipManagedTags({
        credits: row.relationship_credits ?? [],
        works: row.recording_works ?? [],
        extension: row.extension,
        mediumPosition: row.media_volume_number,
      }));
    }

    return tags.filter((tag) => Boolean(normalizeComparableValue(tag.targetValue)));
  }

  static async evaluateFileTags(
    filePath: string,
    desiredTags: ManagedTag[],
    removals: ManagedTag[] = [],
    scrub = false,
  ): Promise<{ changes: RetagDifference[]; removalKeys: string[] }> {
    const metadata = await readMediaMetadata(filePath, { skipCovers: true, duration: false });
    const lookup = buildNativeLookup(metadata);
    mergeMp4KeyedNativeLookup(metadata, lookup, filePath);
    const extension = path.extname(filePath);
    const changes: RetagDifference[] = [];
    for (const tag of desiredTags) {
      const current = getCurrentTagValue(metadata, lookup, tag);
      if (!isTagValueEqual(tag.key, current, tag.targetValue)) {
        changes.push({ field: tag.label, oldValue: current, newValue: tag.targetValue });
      }
    }
    const written = new Set(desiredTags.map((tag) => tag.key));
    for (const tag of removals) {
      if (written.has(tag.key)) continue;
      const current = getCurrentTagValue(metadata, lookup, tag);
      if (normalizeComparableValue(current)) changes.push({ field: tag.label, oldValue: current, newValue: null });
    }
    const vorbis = [".flac", ".ogg", ".oga", ".opus"].includes(extension.toLowerCase());
    const keyIdentity = (key: string) => vorbis ? key.toUpperCase() : key;
    const desiredMap = this.buildAudioTagWriteMap(desiredTags, extension);
    const allowed = new Set(Object.keys(desiredMap).flatMap(key => nativeMediaTagKeys(key, extension)).map(keyIdentity));
    const semanticKey = (key: string) => key.replace(/^----:com\.apple\.iTunes:|^TXXX:/i, "").replace(/[^a-z0-9]/gi, "").toLowerCase();
    for (const position of ["track", "disc"] as const) {
      const keys = [position, `${position}_number`, `${position}_count`];
      if ([...desiredTags, ...removals].some(tag => keys.includes(tag.key))) continue;
      // Unknown positions are outside this write's authority, even with scrub
      // enabled. Preserve their native fields rather than inventing track zero.
      const preserved = this.buildAudioTagWriteMap(keys.map(key => ({
        key, label: key, ffmpegKey: key, targetValue: "1",
        writeAliases: key.endsWith("_count") ? [position === "track" ? "TOTALTRACKS" : "TOTALDISCS"] : [],
      })), extension);
      for (const key of Object.keys(preserved).flatMap(key => nativeMediaTagKeys(key, extension))) allowed.add(keyIdentity(key));
    }
    const owned = new Set([...desiredTags, ...removals].flatMap(tag =>
      [tag.key, tag.ffmpegKey, ...(tag.aliases || []).filter(alias => !["url", "purl", "rating", "key"].includes(alias.toLowerCase())), ...Object.keys(this.buildAudioTagWriteMap([tag], extension))],
    ).map(semanticKey));
    const keyMap = hasNumericMp4NativeIds(metadata) ? readMp4MdtaKeyMap(filePath) : new Map<string, string>();
    const obsolete = new Set<string>();
    const unmanaged = new Set<string>();
    for (const [format, nativeTags] of Object.entries(metadata.native)) {
      if (format === "ID3v1") {
        if (scrub) unmanaged.add("ID3v1");
        continue;
      }
      for (const tag of nativeTags) {
        let key = keyMap.get(tag.id) || tag.id;
        if (key === "UFID" && tag.value && typeof tag.value === "object") {
          key = `UFID:${String((tag.value as { owner_identifier?: string }).owner_identifier || "")}`;
        }
        // Pictures are managed by the cover policy. Gapless playback information
        // describes the encoded stream and must survive metadata cleanup.
        if (/^(APIC(?::.*)?|METADATA_BLOCK_PICTURE|covr|COVERART|COVERARTMIME)$/i.test(key)
          || key === "----:com.apple.iTunes:iTunSMPB" || isNumericMp4NativeId(key)) continue;
        // music-metadata prefixes Matroska simple tags with track: or segment:.
        // ENCODER and DURATION are stream facts ffmpeg writes back on every remux.
        if (format === "matroska") {
          const bare = key.includes(":") ? key.slice(key.lastIndexOf(":") + 1) : key;
          const bareName = bare.toLowerCase();
          if (bareName === "encoder" || bareName === "duration" || bareName === "bps"
            || bareName === "number_of_frames" || bareName === "number_of_bytes"
            || bareName.startsWith("statistics_")) continue;
          if (allowed.has(keyIdentity(bare)) || owned.has(semanticKey(bare))) continue;
        }
        if (allowed.has(keyIdentity(key))) continue;
        if (owned.has(semanticKey(key))) obsolete.add(key);
        else if (scrub) unmanaged.add(key);
      }
    }
    if (obsolete.size) changes.push({ field: "Obsolete tag fields", oldValue: [...obsolete].sort().join(", "), newValue: null });
    if (unmanaged.size) changes.push({ field: "Unmanaged tags", oldValue: [...unmanaged].sort().join(", "), newValue: null });
    // Removal names are shared across formats (MP4 atoms, ID3 frames). A Vorbis
    // comment can only hold printable ASCII names without '=', so other names
    // cannot be present and must not reach a Xiph writer.
    const removable = (key: string) => !vorbis || /^[\x20-\x3C\x3E-\x7D]+$/.test(key);
    return {
      changes,
      removalKeys: [...new Set([...this.buildAudioTagRemovalKeys(removals, extension), ...obsolete, ...unmanaged])]
        .filter(removable),
    };
  }

  private static async evaluateRow(
    row: RetagTrackRow,
    config: MetadataConfig,
    options: RetagEvaluationOptions = {},
  ): Promise<RetagPreviewItem & { removalKeys?: string[] }> {
    const resolvedPath = resolveStoredLibraryPath({
      filePath: row.file_path,
      libraryRoot: row.library_root,
      relativePath: row.relative_path,
    });

    if (!fs.existsSync(resolvedPath)) {
      return {
        id: row.id,
        artistId: row.artist_id,
        albumId: row.album_id,
        mediaId: row.media_id,
        path: resolvedPath,
        missing: true,
        changes: [],
      };
    }

    const desiredTags = options.desiredTags ?? this.buildDesiredTags(row, config);

    const quality = getConfigSection("quality");
    if (!options.desiredTags && quality.embed_lyrics) {
      const lyrics = await resolveLyricsForRetagRow(row, resolvedPath);
      const lyricTag = buildEmbeddedLyricsManagedTag(lyrics);
      if (lyricTag) desiredTags.push(lyricTag);
    }

    const removals = options.removals ?? this.buildRowManagedTagRemovals(row, config, desiredTags);
    if (desiredTags.length === 0 && removals.length === 0) {
      return {
        id: row.id,
        artistId: row.artist_id,
        albumId: row.album_id,
        mediaId: row.media_id,
        path: resolvedPath,
        missing: false,
        changes: [],
      };
    }

    try {
      const { changes, removalKeys } = await this.evaluateFileTags(resolvedPath, desiredTags, removals, config.scrub_audio_tags === true);

      if (quality.embed_cover && !options.skipCover) {
        // Compare the embedded cover exactly as the apply does, reusing the
        // picture from the single metadata parse above (covr-atom fallback for
        // MP4 inside compareEmbeddedAudioCover). This keeps the preview honest —
        // files whose art music-metadata can't read (Atmos M4A) are no longer
        // flagged for embedding forever — with no subprocess. A local cover
        // context is created only when the batch did not supply a shared one.
        const ownsContext = !options.embeddedCoverContext;
        const coverContext = options.embeddedCoverContext
          ?? { byAlbum: new Map(), temporaryDirectories: [], warnings: [], repair: false };
        try {
          const preferredCover = await resolvePreferredEmbeddedCover(row, config, resolvedPath, coverContext);
          if (preferredCover) {
            const comparison = await compareEmbeddedAudioCover(resolvedPath, preferredCover, { coverPrepared: true });
            if (!shouldSkipCoverEmbed(comparison)) {
              changes.push({
                field: "Cover Art",
                oldValue: formatCoverInfo(comparison.current),
                newValue: formatCoverInfo(comparison.target),
              });
            }
          }
        } finally {
          if (ownsContext) {
            for (const tempDir of coverContext.temporaryDirectories) {
              try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
            }
          }
        }
      }

      return {
        id: row.id,
        artistId: row.artist_id,
        albumId: row.album_id,
        mediaId: row.media_id,
        path: resolvedPath,
        missing: false,
        changes,
        removalKeys,
      };
    } catch (error) {
      return {
        id: row.id,
        artistId: row.artist_id,
        albumId: row.album_id,
        mediaId: row.media_id,
        path: resolvedPath,
        missing: false,
        error: error instanceof Error ? error.message : "Metadata read failed",
        changes: [{
          field: "Metadata",
          oldValue: "Unreadable",
          newValue: "Re-tag file",
        }],
      };
    }
  }

  private static async evaluateRows(
    rows: RetagTrackRow[],
    config: MetadataConfig,
    options: RetagEvaluationOptions = {},
  ): Promise<RetagPreviewItem[]> {
    // One cover context for the whole batch so an album's embedded-cover
    // rendition is resolved/downloaded once, not per track.
    const embeddedCoverContext: EmbeddedCoverContext = options.embeddedCoverContext
      ?? { byAlbum: new Map(), temporaryDirectories: [], warnings: [], repair: false };
    const scopedOptions: RetagEvaluationOptions = { ...options, embeddedCoverContext };

    // Read files concurrently (Lidarr-style) instead of one-at-a-time — the
    // per-file disk read/parse is the dominant cost of a preview, so a bounded
    // fan-out cuts wall-clock roughly linearly. Promise.all preserves row order.
    const limit = pLimit(RETAG_EVALUATION_CONCURRENCY);
    try {
      return await Promise.all(
        rows.map((row) => limit(async () => {
          const { removalKeys: _removalKeys, ...preview } = await this.evaluateRow(row, config, scopedOptions);
          return preview;
        })),
      );
    } finally {
      if (!options.embeddedCoverContext) {
        for (const tempDir of embeddedCoverContext.temporaryDirectories) {
          try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
    }
  }

  static async preview(options: RetagScopeOptions = {}): Promise<RetagPreviewItem[]> {
    const config = getConfigSection("metadata") as MetadataConfig;
    if (!isAudioTagMaintenanceEnabled(config)) {
      return [];
    }

    await syncTrackArtistCredits(this.getTrackFileIds(options));
    const rows = this.getTrackRowsByIds(this.getRetagWorkIds(options));
    // Preview must not network-fetch lyrics .
    // Disk tag reads alone decide what would change on Apply.
    const items = await this.evaluateRows(rows, config);
    return items.filter((item) => item.missing || item.changes.length > 0);
  }

  private static async syncEmbeddedCoverForRow(
    row: RetagTrackRow,
    config: MetadataConfig,
    mediaPath: string,
    context: EmbeddedCoverContext,
  ): Promise<EmbeddedCoverSyncOutcome> {
    const quality = getConfigSection("quality");
    if (quality.embed_cover === false) return "unchanged";
    const coverPath = await resolvePreferredEmbeddedCover(row, config, mediaPath, context);
    if (!coverPath) return "unchanged";
    if (shouldSkipCoverEmbed(await compareEmbeddedAudioCover(mediaPath, coverPath, { coverPrepared: true }))) {
      return "unchanged";
    }
    return await embedAudioCover(mediaPath, coverPath, { coverPrepared: true }) ? "embedded" : "failed";
  }

  /**
   * Reconcile only embedded artwork for tracked files. This is the sole
   * backfill/import entry point and shares the same cached-master + full-resolution original
   * as normal retagging; it never downloads artwork or rewrites other tags.
   */
  static async syncEmbeddedCovers(ids: number[]): Promise<RetagApplyResult> {
    const uniqueIds = Array.from(new Set(
      ids.map((id) => Number(id)).filter((id) => Number.isFinite(id)),
    ));
    const result: RetagApplyResult = {
      retagged: 0,
      skipped: 0,
      missing: 0,
      errors: [],
    };
    if (uniqueIds.length === 0) return result;

    const diskMeta: DiskAdmissionMeta = { role: "retag", commandId: currentDiskAdmissionCommandId(), reason: "update embedded covers" };
    const config = getConfigSection("metadata") as MetadataConfig;
    const rowsById = new Map(this.getTrackRowsByIds(uniqueIds).map((row) => [row.id, row]));
    const context: EmbeddedCoverContext = {
      byAlbum: new Map(),
      temporaryDirectories: [],
      warnings: [],
      repair: true,
    };
    const updated: Array<[number, string, number]> = [];

    try {
      for (const id of uniqueIds) {
        const row = rowsById.get(id);
        if (!row) {
          result.missing++;
          continue;
        }
        const mediaPath = resolveStoredLibraryPath({
          filePath: row.file_path,
          libraryRoot: row.library_root,
          relativePath: row.relative_path,
        });
        if (!fs.existsSync(mediaPath)) {
          result.missing++;
          continue;
        }
        try {
          const outcome = await withAlbumFolder(path.dirname(mediaPath), diskMeta, () =>
            withHddIoPermit(diskMeta, () => this.syncEmbeddedCoverForRow(row, config, mediaPath, context)));
          if (outcome === "embedded") {
            const coverPath = await resolvePreferredEmbeddedCover(row, config, mediaPath, context);
            const verified = coverPath
              ? shouldSkipCoverEmbed(await compareEmbeddedAudioCover(mediaPath, coverPath, { coverPrepared: true }))
              : false;
            if (!verified) {
              result.errors.push({ id, error: "Embedded cover verification failed" });
              continue;
            }
            const stat = fs.statSync(mediaPath);
            updated.push([stat.size, stat.mtime.toISOString(), id]);
            result.retagged++;
          } else if (outcome === "failed") {
            result.errors.push({ id, error: "Embedded cover write failed" });
          } else {
            result.skipped++;
          }
        } catch (error) {
          result.errors.push({
            id,
            error: error instanceof Error ? error.message : "Embedded cover sync failed",
          });
        }
      }
    } finally {
      for (const tempDir of context.temporaryDirectories) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
      if (context.warnings.length > 0) result.warnings = [...context.warnings];
    }

    if (updated.length > 0) {
      const update = db.prepare(`
        UPDATE TrackFiles
        SET file_size = ?, modified_at = ?, verified_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `);
      await runGatedChunkedWrite(updated, (values) => update.run(...values), 100, "retag:strip-file-facts");
    }
    return result;
  }

  static createRetagSession(): {
    apply: (ids: number[], options?: { deferPersistence?: boolean }) => Promise<RetagApplyResult>;
    warmAlbumCovers: (ids: number[]) => Promise<void>;
    flushAlbum: () => void;
    warnings: () => string[];
    close: () => void;
  } {
    const embeddedCoverContext: EmbeddedCoverContext = { byAlbum: new Map(), temporaryDirectories: [], warnings: [], repair: true };
    const flushAlbum = () => {
      for (const directory of embeddedCoverContext.temporaryDirectories) {
        try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* best-effort session cleanup */ }
      }
      embeddedCoverContext.byAlbum.clear();
      embeddedCoverContext.temporaryDirectories.length = 0;
    };
    return {
      apply: (ids, options) => this.apply(ids, {
        trackCreditsSynced: true,
        embeddedCoverContext,
        deferPersistence: options?.deferPersistence,
      }),
      warmAlbumCovers: async (ids: number[]) => {
        const metadata = getConfigSection("metadata") as MetadataConfig;
        for (const row of this.getTrackRowsByIds(ids)) {
          const resolvedPath = resolveStoredLibraryPath({
            filePath: row.file_path,
            libraryRoot: row.library_root,
            relativePath: row.relative_path,
          });
          await resolvePreferredEmbeddedCover(row, metadata, resolvedPath, embeddedCoverContext);
        }
      },
      flushAlbum,
      warnings: () => [...embeddedCoverContext.warnings],
      close: flushAlbum,
    };
  }

  static async apply(ids: number[], options: RetagApplyOptions = {}): Promise<RetagApplyResult> {
    const config = getConfigSection("metadata") as MetadataConfig;
    if (!isAudioTagMaintenanceEnabled(config)) {
      throw new Error("Enable fingerprinting, imported audio tag correction, or ReplayGain tagging before applying retag operations.");
    }

    const result: RetagApplyResult = {
      retagged: 0,
      skipped: 0,
      missing: 0,
      errors: [],
    };

    if (!ids || ids.length === 0) {
      return result;
    }

    if (!options.trackCreditsSynced) await syncTrackArtistCredits(ids);
    const rowsById = new Map(this.getTrackRowsByIds(ids).map((row) => [row.id, row]));
    const updateFileRecord = db.prepare(`
      UPDATE TrackFiles
      SET file_size = ?, modified_at = ?, managed_tag_fingerprint = ?, verified_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);

    const pendingUpdates: Array<[number, string, string | null, number]> = []; // [size, mtime, fingerprint, id]
    const rememberFact = (size: number, modifiedAt: string, fingerprint: string | null, fileId: number): void => {
      if (options.deferPersistence) {
        (result.fileFacts ??= []).push({ id: fileId, size, modifiedAt, fingerprint });
        return;
      }
      pendingUpdates.push([size, modifiedAt, fingerprint, fileId]);
    };
    const quality = getConfigSection("quality");
    const embeddedCoverContext: EmbeddedCoverContext = options.embeddedCoverContext ?? {
      byAlbum: new Map(),
      temporaryDirectories: [],
      warnings: [],
      repair: true,
    };

    const applyPreferredCover = async (
      row: RetagTrackRow,
      mediaPath: string,
      id: number,
    ): Promise<EmbeddedCoverSyncOutcome> => {
      const outcome = await this.syncEmbeddedCoverForRow(
        row,
        config,
        mediaPath,
        embeddedCoverContext,
      );
      if (outcome === "failed") {
        result.errors.push({ id, error: "Embedded cover write failed" });
      }
      return outcome;
    };

    let processedCount = 0;
    for (const id of ids) {
      processedCount++;
      options.onFileStart?.(processedCount, ids.length);

      const row = rowsById.get(id);
      if (!row) {
        result.errors.push({ id, error: "TrackFiles row not found" });
        options.onProgress?.(processedCount, ids.length);
        continue;
      }

      // Write Tags uses persisted catalog + local assets only. Barcode/ISRC
      // lookups, AcoustID, and fpcalc belong to identification, not retag.
      // A 2.13.6 library-wide retag mixed those together and wedged the live
      // server (one file at a time against MusicBrainz while 5k refresh
      // commands fought for the writer).
      // A matching fingerprint is decided from the row. Do not stat or open.
      // Build the catalogue projection once: the skip check and a later write
      // both need the same desired tags and fingerprint.
      const onlyTagKeys = options.onlyTagKeys;
      const desiredTagsArr = onlyTagKeys
        ? this.buildDesiredTags(row, config).filter((tag) => onlyTagKeys.has(tag.key))
        : this.buildDesiredTags(row, config);
      const fingerprint = onlyTagKeys
        ? row.managed_tag_fingerprint
        : this.retagFingerprint(config, quality, desiredTagsArr, row);
      if (!onlyTagKeys && !(quality.embed_lyrics && options.lyricsByFileId?.size) && fingerprint && this.managedStampEquals(row, fingerprint)) {
        result.skipped++;
        options.onProgress?.(processedCount, ids.length);
        continue;
      }
      try {
        const resolvedPath = resolveStoredLibraryPath({
          filePath: row.file_path,
          libraryRoot: row.library_root,
          relativePath: row.relative_path,
        });
        await withMediaFileLock(resolvedPath, async () => {
          const current = db.prepare("SELECT file_path FROM TrackFiles WHERE id = ?").get(id) as { file_path: string } | undefined;
          if (!current || current.file_path !== row.file_path) throw new Error(`TrackFiles #${id} changed path before retag`);

          if (!fs.existsSync(resolvedPath)) {
            result.missing++;
            return;
          }


          if (quality.embed_lyrics && (!onlyTagKeys || onlyTagKeys.has("lyrics"))) {
            const lyrics = await resolveLyricsForRetagRow(row, resolvedPath, options.lyricsByFileId);
            const lyricTag = buildEmbeddedLyricsManagedTag(lyrics);
            if (lyricTag) desiredTagsArr.push(lyricTag);
          }

          const removals = this.buildRowManagedTagRemovals(row, config, desiredTagsArr)
            .filter((tag) => !onlyTagKeys || onlyTagKeys.has(tag.key));
          const evaluationOptions: RetagEvaluationOptions = {
            desiredTags: desiredTagsArr,
            removals,
            embeddedCoverContext,
            ...(onlyTagKeys ? { skipCover: true } : {}),
          };
          const preview = await this.evaluateRow(row, config, evaluationOptions);
          if (!preview.missing && preview.changes.length === 0) {
            const stat = fs.statSync(resolvedPath);
            rememberFact(stat.size, stat.mtime.toISOString(), fingerprint, id);
            result.skipped++;
            return;
          }

          const desiredTags = this.buildAudioTagWriteMap(desiredTagsArr, row.extension);
          const removalKeys = preview.removalKeys ?? this.buildAudioTagRemovalKeys(removals, row.extension);

          if (shouldSkipEmbeddedAudioTagWrite(row)) {
            result.errors.push({
              id,
              error: `${row.extension || "file"} cannot store Picard multi-value tags; the file was left unchanged`,
            });
            return;
          }

          // Remove unwanted fields in the same atomic rewrite as the desired
          // tags, so a failed write never leaves an already-scrubbed original.
          // Resolve the album cover (cached per album in the session) up front
          // and fold it into the tag rewrite when it differs from the embedded
          // one: one copy/verify/replace of the audio file instead of two.
          let combinedCover: string | null = null;
          if (quality.embed_cover !== false && !onlyTagKeys) {
            const coverPath = await resolvePreferredEmbeddedCover(row, config, resolvedPath, embeddedCoverContext);
            if (coverPath && !shouldSkipCoverEmbed(await compareEmbeddedAudioCover(resolvedPath, coverPath, { coverPrepared: true }))) {
              combinedCover = coverPath;
            }
          }
          const write = await writeMetadataWithCover(resolvedPath, desiredTags, removalKeys, combinedCover, { coverPrepared: true });
          if (!write.success) {
            const message = write.error || "Metadata write failed";
            if (metadataWriteFailureKind(message) === "warning") {
              embeddedCoverContext.warnings.push(`File #${id}: ${message}`);
              result.skipped++;
              return;
            }
            result.errors.push({ id, error: message });
            return;
          }

          if (!write.coverEmbedded && combinedCover) {
            const coverOutcome = await applyPreferredCover(row, resolvedPath, id);
            if (coverOutcome === "failed") {
              return;
            }
          }

          const stat = fs.statSync(resolvedPath);
          // The writer already read the tags back once. A second music-metadata
          // pass used to disagree with that read-back and stamp a null fingerprint.
          rememberFact(stat.size, stat.mtime.toISOString(), fingerprint, id);
          result.retagged++;
        });
      } catch (error) {
        result.errors.push({
          id,
          error: error instanceof Error ? error.message : "Tag write failed",
        });
      }

      options.onProgress?.(processedCount, ids.length);
      if (processedCount % 5 === 0) {
        await yieldRetagToEventLoop();
      }
    }

    for (const tempDir of options.embeddedCoverContext ? [] : embeddedCoverContext.temporaryDirectories) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
    }
    if (embeddedCoverContext.warnings.length > 0) {
      result.warnings = [...embeddedCoverContext.warnings];
    }

    // Wait asynchronously between short commits. A catalog writer must not
    // turn successfully written tags into a failed job at the batch boundary.
    if (pendingUpdates.length > 0) {
      await runGatedChunkedWrite(pendingUpdates, ([size, mtime, stamp, id]) => {
        updateFileRecord.run(size, mtime, stamp, id);
      }, 25, "retag:file-facts");
    }

    return result;
  }

  static async applyByQuery(options: RetagScopeOptions = {}): Promise<RetagApplyResult> {
    const config = getConfigSection("metadata") as MetadataConfig;
    if (!isAudioTagMaintenanceEnabled(config)) {
      throw new Error("Enable fingerprinting, imported audio tag correction, or ReplayGain tagging before applying retag operations.");
    }

    // `apply` performs the same diff and skips aligned files. Pass exact row
    // identities instead of evaluating the scope first, which used to parse
    // every file twice. Files already stamped against the current catalogue
    // are left out of the batch. Batching also keeps a large library below
    // SQLite's bound-variable limit.
    const ids = this.getRetagWorkIds(options);
    const result: RetagApplyResult = {
      retagged: 0,
      skipped: 0,
      missing: 0,
      errors: [],
    };
    let completed = 0;
    for (let offset = 0; offset < ids.length; offset += RETAG_APPLY_QUERY_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + RETAG_APPLY_QUERY_BATCH_SIZE);
      const batchResult = await this.apply(batch, {
        onProgress: (batchCompleted) => options.onProgress?.(completed + batchCompleted, ids.length),
      });
      await yieldRetagToEventLoop();
      result.retagged += batchResult.retagged;
      result.skipped += batchResult.skipped;
      result.missing += batchResult.missing;
      result.errors.push(...batchResult.errors);
      if (batchResult.warnings?.length) result.warnings = [...(result.warnings ?? []), ...batchResult.warnings];
      completed += batch.length;
    }
    return result;
  }

  /**
   * Lidarr-style strip tags: remove embedded metadata from audio files without
   * rewriting catalog tags. Skips Atmos/spatial files that are not safely writable.
   */
  static async stripTags(ids: number[], options: { deferPersistence?: boolean } = {}): Promise<RetagApplyResult> {
    const uniqueIds = Array.from(new Set(ids.map((id) => Number(id)).filter((id) => Number.isFinite(id))));
    const result: RetagApplyResult = {
      retagged: 0,
      skipped: 0,
      missing: 0,
      errors: [],
    };
    if (uniqueIds.length === 0) return result;

    const rows = this.getTrackRowsByIds(uniqueIds);
    const found = new Set(rows.map((row) => row.id));
    for (const id of uniqueIds) {
      if (!found.has(id)) result.missing++;
    }

    for (const row of rows) {
      const resolvedPath = resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root,
      });
      if (!fs.existsSync(resolvedPath)) {
        result.missing++;
        continue;
      }
      if (shouldSkipEmbeddedAudioTagWrite(row)) {
        result.skipped++;
        continue;
      }
      const scrubbed = await removeAllTags(resolvedPath);
      if (!scrubbed) {
        result.errors.push({ id: row.id, error: "Tag strip failed" });
        continue;
      }
      const stats = fs.statSync(resolvedPath);
      if (options.deferPersistence) {
        (result.fileFacts ??= []).push({
          id: row.id,
          size: stats.size,
          modifiedAt: stats.mtime.toISOString(),
          fingerprint: null,
        });
      } else {
        await withSqliteWriteGate(() => db.prepare(`UPDATE TrackFiles
          SET file_size = ?, modified_at = ?, managed_tag_fingerprint = NULL, verified_at = CURRENT_TIMESTAMP
          WHERE id = ? AND file_path = ?`)
          .run(stats.size, stats.mtime.toISOString(), row.id, row.file_path), "retag:strip-file-facts");
      }
      result.retagged++;
    }

    return result;
  }
}



