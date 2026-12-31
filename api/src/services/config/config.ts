import {
  BACKUP_RETENTION_COUNT_DEFAULT,
  BACKUP_RETENTION_COUNT_MAX,
  BACKUP_RETENTION_COUNT_MIN,
  BACKUP_RETENTION_DAYS_DEFAULT,
  BACKUP_RETENTION_DAYS_MAX,
  BACKUP_RETENTION_DAYS_MIN,
  COMPILATION_POLICY_CONTRACT_VALUES as COMPILATION_POLICY_VALUES,
  CREDITED_SCOPE_VALUES,
  LIBRARY_PATH_ENV_VARIABLES,
  LIBRARY_PATH_KEYS,
  type BackupConfigContract,
  type CompilationPolicyContract as CompilationPolicy,
  type CreditedScope,
  type LibraryPathKey,
  type LosslessStorageValue,
  type PathSettingsContract,
  PUSH_SERVICES,
  type PushService,
} from "../../contracts/config.js";
const DEFAULT_COMPILATION_POLICY: CompilationPolicy = "original_discography";
import { db } from "../../database.js";
import path from "path";
import { REPO_ROOT, CONFIG_DIR, APP_DATA_DIR } from "./bootstrap.js";
export { REPO_ROOT, CONFIG_DIR, APP_DATA_DIR };
import { normalizeMbHost } from "../catalog/mb-connection.js";
import { toRemoteFolder } from "../media-servers/folder-mapping.js";
import { resolveAlbumArtistMode, type AlbumArtistMode } from "../mediafiles/album-artist-mode.js";

export type BackupConfig = BackupConfigContract;

export interface AppConfig {
  admin_password: string;
  acoustid_api_key?: string; // Optional AcoustID Client API Key
}

export interface MonitoringConfig {
  enable_active_monitoring: boolean;   // Enable scheduled monitoring checks
  monitor_new_artists: boolean;        // Auto-monitor artists discovered during root scans
  remove_unmonitored_files: boolean;   // Remove files for items no longer monitored
  recycle_bin_days: number;            // Days a deleted library file is kept; 0 deletes at once
  recycle_bin_path: string;            // Optional custom recycle bin folder; empty uses .discogenius-recycle per library
  remove_stray_files: boolean;         // Remove files no library item uses after a folder scan
}

export interface FilteringConfig {
  // MusicBrainz release-group primary types
  include_album: boolean;              // Primary type: Album
  include_single: boolean;             // Primary type: Single
  include_ep: boolean;                 // Primary type: EP
  include_broadcast: boolean;          // Primary type: Broadcast
  include_other: boolean;              // Primary type: Other (MusicBrainz's own)

  // MusicBrainz release-group secondary types. A Release Group with none at all
  // passes on its primary type alone, so there is no synthetic "Studio" key.
  include_compilation: boolean;        // Secondary type: Compilation
  include_soundtrack: boolean;         // Secondary type: Soundtrack
  include_live: boolean;               // Secondary type: Live
  include_remix: boolean;              // Secondary type: Remix
  include_dj_mix: boolean;             // Secondary type: DJ-mix
  include_mixtape_street: boolean;     // Secondary type: Mixtape/Street
  include_demo: boolean;               // Secondary type: Demo
  // The rest of MusicBrainz's secondary taxonomy.
  include_spokenword: boolean;         // Secondary type: Spokenword
  include_interview: boolean;          // Secondary type: Interview
  include_audiobook: boolean;          // Secondary type: Audiobook
  include_audio_drama: boolean;        // Secondary type: Audio drama
  include_field_recording: boolean;    // Secondary type: Field recording

  /**
   * MusicBrainz release statuses. Edition eligibility for *automatic* curation
   * only — an excluded Edition stays stored, visible, usable as matching
   * evidence, and monitorable by hand.
   */
  include_status_official: boolean;
  include_status_promotion: boolean;
  include_status_bootleg: boolean;
  include_status_pseudo_release: boolean;
  include_status_withdrawn: boolean;
  include_status_cancelled: boolean;
  include_status_expunged: boolean;

  include_spatial: boolean;            // Include spatial/surround release-group slots
  include_videos: boolean;             // Monitor music videos
  /** Official Music Video / OMV (`video` + `official`). Factory default ON. */
  include_video_official: boolean;
  /** Official lyric videos (`lyric`). Factory default OFF. */
  include_video_lyric: boolean;
  /** Live performance videos (`live`). Factory default ON. */
  include_video_live: boolean;
  /**
   * Visualiser cuts + Official Audio / audio-only (`visualizer` + `audio`).
   * Factory default OFF. One Settings toggle covers both catalog classes.
   */
  include_video_visualizer: boolean;
  /**
   * Legacy alias for Official Audio only. Kept for config API compatibility;
   * the UI no longer exposes it. Filter logic prefers `include_video_visualizer`.
   */
  include_video_official_audio: boolean;
  prefer_explicit: boolean;            // Prefer explicit versions over clean
  skip_single_versions: boolean;       // A shorter version on a single is no reason to keep the single
  enable_redundancy_filter: boolean;   // Automatic curation. Key kept; the setting is labelled Automatic curation.
  compilation_policy: CompilationPolicy; // Compilations only fill gaps, or compete for fewest albums
  credited_scope: CreditedScope;       // Albums by others that come with a followed artist
  require_provider_availability: boolean; // Only mark release groups wanted when a provider offer exists
}

export interface PathConfig {
  music_path: string;
  spatial_path: string;
  video_path: string;
  create_empty_artist_folders?: boolean;
  /** separated | inline (linked when possible) | inline_only (skip orphan/separated downloads) */
  video_folder_layout?: "separated" | "inline" | "inline_only";
  minimum_free_space_gb: number;
}

export interface NamingConfig {
  artist_folder: string;        // Folder name for artists
  album_track_path_single: string; // Relative path (incl. filename stem) for tracks in single-volume albums
  album_track_path_multi: string;  // Relative path (incl. filename stem) for tracks in multi-volume albums
  video_file: string;              // Video filename stem (without extension)
}

/**
 * Controls when audio file tags are written.
 * - "no"        — Never write tags
 * - "new_files" — Only write tags on newly downloaded/imported files
 * - "all_files" — Write tags on all files (existing + new)
 * - "sync"      — Legacy alias for tagging all imported files. Metadata refresh
 *                 never rewrites files; Retag is an explicit command.
 */
export type WriteAudioTagsPolicy = "no" | "new_files" | "all_files" | "sync";

export interface MetadataConfig {
  /** Prefer canonical catalog/CAA artwork or streaming-provider artwork. */
  artwork_preference: "canonical" | "provider";
  save_album_cover: boolean;
  album_cover_name: string;
  album_cover_resolution: "origin" | number;
  save_artist_picture: boolean;
  artist_picture_name: string;
  artist_picture_resolution: number | string;
  save_video_thumbnail: boolean;
  embed_video_thumbnail?: boolean;
  video_thumbnail_resolution: "origin" | "640x360" | "1280x720" | "160x107" | "480x320" | "750x500" | "1080x720";
  save_lyrics: boolean;
  save_nfo: boolean;
  embed_album_review?: boolean;
  enable_fingerprinting: boolean;
  enable_discovery: boolean;           // Popular and new music from ListenBrainz on the Discover page
  write_tidal_url: boolean;
  embed_replaygain?: boolean;
  /** tag write policy. */
  write_audio_tags_policy?: WriteAudioTagsPolicy;
  /** Remove all existing tags before writing desired ones (scrub existing tags first). */
  scrub_audio_tags?: boolean;
  /**
   * ALBUMARTIST spelling. `plex_jellyfin` (default): one primary MusicBrainz
   * name, or Various Artists. `picard`: the release credit with join phrases.
   */
  album_artist_mode: AlbumArtistMode;
  /** Legacy. `true` migrates to `album_artist_mode: "picard"` and is not saved again. */
  full_album_artist_credit?: boolean;
  /** Artist names from MusicBrainz locale aliases (Picard "translate artist names"). On: "Tchaikovsky", not "Пётр Ильич Чайковский". */
  translate_artist_names?: boolean;
  /** Locale preference, comma separated, first match wins. */
  artist_name_locales?: string;
  /** Keep names already written in Latin script. */
  translate_artist_names_skip_latin?: boolean;
}

export interface AccountConfig {
  userId?: number;
  username?: string;
  firstName?: string | null;
  lastName?: string | null;
  fullName?: string | null;
  email?: string;
  countryCode?: string;
  picture?: string | null;
}

export interface QualityConfig {
  audio_quality: "low" | "normal" | "high" | "max";
  video_quality: "sd" | "hd" | "fhd" | "uhd";
  /** Preferred codec when a service has a video in several at the same resolution. */
  video_codec: "h264" | "vp9" | "av1";
  embed_cover: boolean;
  embed_lyrics: boolean;
  upgrade_existing_files: boolean;
  convert_video_mp4?: boolean;
  extract_flac?: boolean;
  /**
   * Store every stereo lossless source (ALAC, WAV, AIFF, WavPack, APE) as this
   * format, bit-exact. "off" keeps sources as delivered.
   */
  lossless_storage?: LosslessStorageValue;
  /** Re-encode library FLAC at level 8 where that saves more than a threshold. */
  recompress_flac_level8?: boolean;
  /** Re-encode when level 8 saves more than this share of the file (percent)... */
  flac_recompress_min_saving_percent?: number;
  /** ...or more than this many KiB. */
  flac_recompress_min_saving_kb?: number;
  /** Concurrent CPU jobs for library file passes; 0 = automatic. */
  file_pass_workers?: number;
  /** Scratch directory for library file passes; empty = `<config>/tmp/file-passes`. */
}

export interface StreamingConfig {
  /**
   * Active/default streaming provider id (e.g. "tidal", "apple-music"). Drives
   * `getDefaultStreamingProvider()` instead of a hardcoded value. When unset or
   * pointing at an unregistered provider the manager falls back to the first
   * registered provider.
   */
  default_provider?: string;
  /**
   * User-ordered provider preference (first = most preferred). Used as the
   * tie-break when two providers offer equal-quality/equal-coverage matches.
   * Unknown ids are ignored; providers missing from the list rank after the
   * listed ones in registration order. When unset, the default provider leads.
   */
  provider_priority?: string[];
}

/**
 * Canonical catalog source selection (see docs/MB_LOCAL_MODE.md). `servarr` =
 * Servarr Metadata Server / Skyhook (default, replicate-and-refresh); `musicbrainz`
 * = a local MusicBrainz-docker read directly from Postgres. `musicbrainz_host` is
 * just the host/IP (optionally `host:postgresPort` for advanced setups); the
 * Postgres DSN and co-located `/ws/2`+Solr URL are derived centrally.
 * The env vars `DISCOGENIUS_CATALOG_SOURCE` (`servarr-metadata`|`musicbrainz-local`)
 * and `DISCOGENIUS_MUSICBRAINZ_HOST` / `MB_LOCAL_HOST` override the stored values.
 */
export interface CatalogConfig {
  source: "servarr" | "musicbrainz";
  musicbrainz_host: string;
}

export interface MediaServersConfig {
  plex_enabled: boolean;
  plex_url: string;
  plex_token: string;
  /** Each library folder as Plex names it. Empty: the same name as here. */
  plex_music_path: string;
  plex_spatial_path: string;
  plex_video_path: string;
  jellyfin_enabled: boolean;
  jellyfin_url: string;
  jellyfin_api_key: string;
  jellyfin_music_path: string;
  jellyfin_spatial_path: string;
  jellyfin_video_path: string;
}

export interface NotificationsConfig {
  enabled: boolean;
  service: PushService;
  url: string;
  token: string;
}

export interface DiscoGeniusConfig {
  app: AppConfig;
  backup: BackupConfig;
  monitoring: MonitoringConfig;
  filtering: FilteringConfig;
  path: PathConfig;
  naming: NamingConfig;
  metadata: MetadataConfig;
  quality: QualityConfig;
  streaming: StreamingConfig;
  catalog: CatalogConfig;
  media_servers?: MediaServersConfig;
  notifications: NotificationsConfig;
  account?: AccountConfig;
}

/**
 * Factory configuration.
 *
 * Exported so the taxonomy contract can assert the shipped defaults rather
 * than restate them — a default that drifts from its stated intent is the
 * kind of change nobody notices until a library curates differently.
 */
export const DEFAULT_CONFIG: DiscoGeniusConfig = {
  app: {
    admin_password: "",
  },
  backup: {
    retention_count: BACKUP_RETENTION_COUNT_DEFAULT,
    retention_days: BACKUP_RETENTION_DAYS_DEFAULT,
  },
  monitoring: {
    enable_active_monitoring: true,
    monitor_new_artists: false,
    remove_unmonitored_files: false,
    recycle_bin_days: 0,
    recycle_bin_path: "",
    remove_stray_files: false,
  },
  quality: {
    audio_quality: "max",
    video_quality: "uhd",
    video_codec: "h264",
    embed_cover: true,
    embed_lyrics: true,
    upgrade_existing_files: false,
    convert_video_mp4: true,
    extract_flac: true,
    lossless_storage: "flac",
    recompress_flac_level8: false,
    flac_recompress_min_saving_percent: 0.5,
    flac_recompress_min_saving_kb: 1024,
    file_pass_workers: 0,
  },
  filtering: {
    enable_redundancy_filter: true,
    compilation_policy: DEFAULT_COMPILATION_POLICY,
    credited_scope: "release_and_track_credit",
    prefer_explicit: true,
    skip_single_versions: false,
    include_album: true,
    include_ep: true,
    include_single: true,
    // A broadcast is a radio session, and `Other` also carries the untyped and
    // the unrecognised. Both are off: a discography is albums, EPs and singles
    // until the user says otherwise.
    include_broadcast: false,
    include_other: false,
    include_compilation: true,
    include_soundtrack: true,
    include_live: true,
    include_remix: true,
    include_dj_mix: true,
    include_mixtape_street: true,
    include_demo: true,
    // Field recording is environmental sound released as music; MusicBrainz
    // added it after Lidarr's list and Lidarr still does not model it.
    include_field_recording: true,
    // Speech rather than music.
    include_spokenword: false,
    include_interview: false,
    include_audiobook: false,
    include_audio_drama: false,
    // Only Official. A bootleg or pseudo-release is a worse copy of a record
    // the user already gets, not additional coverage; a Release with no status
    // at all is not a statement that it is official.
    include_status_official: true,
    include_status_promotion: false,
    include_status_bootleg: false,
    include_status_pseudo_release: false,
    include_status_withdrawn: false,
    include_status_cancelled: false,
    include_status_expunged: false,
    include_spatial: false,
    include_videos: false,
    include_video_official: true,
    include_video_lyric: false,
    include_video_live: true,
    include_video_visualizer: false,
    include_video_official_audio: false,
    require_provider_availability: true,
  },
  path: {
    music_path: "/library/stereo-music",
    spatial_path: "/library/spatial-music",
    video_path: "/library/music-videos",
    create_empty_artist_folders: false,
    video_folder_layout: "separated",
    minimum_free_space_gb: 10,
  },
  naming: {
    artist_folder: "{Artist Name} {mbid-{Artist MbId}}",
    // The release MBID makes otherwise identical title/year editions distinct.
    // Existing user templates stay untouched because these are fresh defaults.
    album_track_path_single: "{Edition Title} ({Release Year}) {mbid-{Edition MbId}}/{track:00} - {Track Title}",
    album_track_path_multi: "{Edition Title} ({Release Year}) {mbid-{Edition MbId}}/{medium:0}{track:00} - {Track Title}",
    // The default "separated" layout already puts video files in per-artist
    // folders, so the artist prefix in the filename is redundant. Include
    // {Video Type} so Plex/Jellyfin extras classification is template-owned
    // (no hardcoded suffix append after render). Prefer full video title so
    // shared venue/live parentheticals survive rename.
    video_file: "{Video Title}{Video Type} {{Provider Name}-{Provider VideoId}}",
  },
  metadata: {
    artwork_preference: "canonical",
    save_album_cover: true,
    album_cover_name: "cover.jpg",
    album_cover_resolution: 1200,
    save_artist_picture: true,
    artist_picture_name: "folder.jpg",
    artist_picture_resolution: "origin",
    save_video_thumbnail: true,
    embed_video_thumbnail: true,
    video_thumbnail_resolution: "origin",
    save_lyrics: true,
    save_nfo: true,
    embed_album_review: true,
    enable_fingerprinting: true,
    enable_discovery: true,
    write_tidal_url: false,
    embed_replaygain: true,
    write_audio_tags_policy: "new_files",
    scrub_audio_tags: false,
    album_artist_mode: "plex_jellyfin",
    translate_artist_names: true,
    artist_name_locales: "en,nl",
    translate_artist_names_skip_latin: true,
  },
  streaming: {
    default_provider: "tidal",
  },
  catalog: {
    source: "servarr",
    musicbrainz_host: "localhost",
  },
  media_servers: {
    plex_enabled: false,
    plex_url: "",
    plex_token: "",
    plex_music_path: "",
    plex_spatial_path: "",
    plex_video_path: "",
    jellyfin_enabled: false,
    jellyfin_url: "",
    jellyfin_api_key: "",
    jellyfin_music_path: "",
    jellyfin_spatial_path: "",
    jellyfin_video_path: "",
  },
  notifications: {
    enabled: false,
    service: "ntfy",
    url: "",
    token: "",
  },
  account: {}
};

let lastRead: { stored: string; config: DiscoGeniusConfig } | null = null;

function cloneConfig<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function normalizeBackupConfig(raw?: Partial<BackupConfig>): BackupConfig {
  const count = Number(raw?.retention_count);
  const days = Number(raw?.retention_days);
  return {
    retention_count: Number.isInteger(count) && count >= BACKUP_RETENTION_COUNT_MIN && count <= BACKUP_RETENTION_COUNT_MAX
      ? count
      : DEFAULT_CONFIG.backup.retention_count,
    retention_days: Number.isInteger(days) && days >= BACKUP_RETENTION_DAYS_MIN && days <= BACKUP_RETENTION_DAYS_MAX
      ? days
      : DEFAULT_CONFIG.backup.retention_days,
  };
}

function normalizeMonitoringConfig(raw?: Partial<MonitoringConfig>): MonitoringConfig {
  return {
    enable_active_monitoring: typeof raw?.enable_active_monitoring === "boolean"
      ? raw.enable_active_monitoring
      : DEFAULT_CONFIG.monitoring.enable_active_monitoring,
    monitor_new_artists: typeof raw?.monitor_new_artists === "boolean"
      ? raw.monitor_new_artists
      : DEFAULT_CONFIG.monitoring.monitor_new_artists,
    remove_unmonitored_files: typeof raw?.remove_unmonitored_files === "boolean"
      ? raw.remove_unmonitored_files
      : DEFAULT_CONFIG.monitoring.remove_unmonitored_files,
    recycle_bin_days: Number.isInteger(raw?.recycle_bin_days) && raw!.recycle_bin_days! >= 0
      ? raw!.recycle_bin_days!
      : DEFAULT_CONFIG.monitoring.recycle_bin_days,
    recycle_bin_path: typeof raw?.recycle_bin_path === "string"
      ? raw.recycle_bin_path.trim()
      : DEFAULT_CONFIG.monitoring.recycle_bin_path,
    remove_stray_files: typeof raw?.remove_stray_files === "boolean"
      ? raw.remove_stray_files
      : DEFAULT_CONFIG.monitoring.remove_stray_files,
  };
}

function normalizeFilteringConfig(raw?: Partial<FilteringConfig>): FilteringConfig {
  return {
    enable_redundancy_filter: raw?.enable_redundancy_filter ?? DEFAULT_CONFIG.filtering.enable_redundancy_filter,
    compilation_policy: (COMPILATION_POLICY_VALUES as readonly string[]).includes(String(raw?.compilation_policy))
      ? raw!.compilation_policy as CompilationPolicy
      : DEFAULT_CONFIG.filtering.compilation_policy,
    credited_scope: CREDITED_SCOPE_VALUES.find((scope) => scope === raw?.credited_scope) ?? DEFAULT_CONFIG.filtering.credited_scope,
    prefer_explicit: raw?.prefer_explicit ?? DEFAULT_CONFIG.filtering.prefer_explicit,
    skip_single_versions: raw?.skip_single_versions ?? DEFAULT_CONFIG.filtering.skip_single_versions,
    include_album: raw?.include_album ?? DEFAULT_CONFIG.filtering.include_album,
    include_ep: raw?.include_ep ?? DEFAULT_CONFIG.filtering.include_ep,
    include_single: raw?.include_single ?? DEFAULT_CONFIG.filtering.include_single,
    include_broadcast: raw?.include_broadcast ?? DEFAULT_CONFIG.filtering.include_broadcast,
    include_other: raw?.include_other ?? DEFAULT_CONFIG.filtering.include_other,
    include_spokenword: raw?.include_spokenword ?? DEFAULT_CONFIG.filtering.include_spokenword,
    include_interview: raw?.include_interview ?? DEFAULT_CONFIG.filtering.include_interview,
    include_audiobook: raw?.include_audiobook ?? DEFAULT_CONFIG.filtering.include_audiobook,
    include_audio_drama: raw?.include_audio_drama ?? DEFAULT_CONFIG.filtering.include_audio_drama,
    include_field_recording: raw?.include_field_recording ?? DEFAULT_CONFIG.filtering.include_field_recording,
    include_status_official: raw?.include_status_official ?? DEFAULT_CONFIG.filtering.include_status_official,
    include_status_promotion: raw?.include_status_promotion ?? DEFAULT_CONFIG.filtering.include_status_promotion,
    include_status_bootleg: raw?.include_status_bootleg ?? DEFAULT_CONFIG.filtering.include_status_bootleg,
    include_status_pseudo_release: raw?.include_status_pseudo_release ?? DEFAULT_CONFIG.filtering.include_status_pseudo_release,
    include_status_withdrawn: raw?.include_status_withdrawn ?? DEFAULT_CONFIG.filtering.include_status_withdrawn,
    include_status_cancelled: raw?.include_status_cancelled ?? DEFAULT_CONFIG.filtering.include_status_cancelled,
    include_status_expunged: raw?.include_status_expunged ?? DEFAULT_CONFIG.filtering.include_status_expunged,
    include_compilation: raw?.include_compilation ?? DEFAULT_CONFIG.filtering.include_compilation,
    include_soundtrack: raw?.include_soundtrack ?? DEFAULT_CONFIG.filtering.include_soundtrack,
    include_live: raw?.include_live ?? DEFAULT_CONFIG.filtering.include_live,
    include_remix: raw?.include_remix ?? DEFAULT_CONFIG.filtering.include_remix,
    include_dj_mix: raw?.include_dj_mix ?? DEFAULT_CONFIG.filtering.include_dj_mix,
    include_mixtape_street: raw?.include_mixtape_street ?? DEFAULT_CONFIG.filtering.include_mixtape_street,
    include_demo: raw?.include_demo ?? DEFAULT_CONFIG.filtering.include_demo,
    include_spatial: raw?.include_spatial ?? DEFAULT_CONFIG.filtering.include_spatial,
    include_videos: raw?.include_videos ?? DEFAULT_CONFIG.filtering.include_videos,
    include_video_official: raw?.include_video_official ?? DEFAULT_CONFIG.filtering.include_video_official,
    include_video_lyric: raw?.include_video_lyric ?? DEFAULT_CONFIG.filtering.include_video_lyric,
    include_video_live: raw?.include_video_live ?? DEFAULT_CONFIG.filtering.include_video_live,
    include_video_visualizer: raw?.include_video_visualizer ?? DEFAULT_CONFIG.filtering.include_video_visualizer,
    include_video_official_audio:
      raw?.include_video_official_audio ?? DEFAULT_CONFIG.filtering.include_video_official_audio,
    require_provider_availability: raw?.require_provider_availability ?? DEFAULT_CONFIG.filtering.require_provider_availability,
  };
}

function normalizeMetadataConfig(raw?: Partial<MetadataConfig>): MetadataConfig {
  const writeAudioTagsPolicy = raw?.write_audio_tags_policy;

  return {
    artwork_preference: raw?.artwork_preference === "provider" ? "provider" : "canonical",
    save_album_cover: raw?.save_album_cover ?? DEFAULT_CONFIG.metadata.save_album_cover,
    album_cover_name: raw?.album_cover_name ?? DEFAULT_CONFIG.metadata.album_cover_name,
    album_cover_resolution: raw?.album_cover_resolution ?? DEFAULT_CONFIG.metadata.album_cover_resolution,
    save_artist_picture: raw?.save_artist_picture ?? DEFAULT_CONFIG.metadata.save_artist_picture,
    artist_picture_name: raw?.artist_picture_name ?? DEFAULT_CONFIG.metadata.artist_picture_name,
    artist_picture_resolution: raw?.artist_picture_resolution ?? DEFAULT_CONFIG.metadata.artist_picture_resolution,
    save_video_thumbnail: raw?.save_video_thumbnail ?? DEFAULT_CONFIG.metadata.save_video_thumbnail,
    embed_video_thumbnail: raw?.embed_video_thumbnail ?? DEFAULT_CONFIG.metadata.embed_video_thumbnail,
    video_thumbnail_resolution: raw?.video_thumbnail_resolution ?? DEFAULT_CONFIG.metadata.video_thumbnail_resolution,
    save_lyrics: raw?.save_lyrics ?? DEFAULT_CONFIG.metadata.save_lyrics,
    save_nfo: raw?.save_nfo ?? DEFAULT_CONFIG.metadata.save_nfo,
    embed_album_review: raw?.embed_album_review ?? DEFAULT_CONFIG.metadata.embed_album_review,
    enable_fingerprinting: raw?.enable_fingerprinting ?? DEFAULT_CONFIG.metadata.enable_fingerprinting,
    enable_discovery: raw?.enable_discovery ?? DEFAULT_CONFIG.metadata.enable_discovery,
    write_tidal_url: raw?.write_tidal_url ?? DEFAULT_CONFIG.metadata.write_tidal_url,
    embed_replaygain: raw?.embed_replaygain ?? DEFAULT_CONFIG.metadata.embed_replaygain,
    write_audio_tags_policy: writeAudioTagsPolicy === "no"
      || writeAudioTagsPolicy === "new_files"
      || writeAudioTagsPolicy === "all_files"
      || writeAudioTagsPolicy === "sync"
      ? writeAudioTagsPolicy
      : DEFAULT_CONFIG.metadata.write_audio_tags_policy,
    scrub_audio_tags: raw?.scrub_audio_tags ?? DEFAULT_CONFIG.metadata.scrub_audio_tags,
    album_artist_mode: resolveAlbumArtistMode(raw),
    translate_artist_names: raw?.translate_artist_names ?? DEFAULT_CONFIG.metadata.translate_artist_names,
    artist_name_locales: typeof raw?.artist_name_locales === "string" && raw.artist_name_locales.trim()
      ? raw.artist_name_locales.trim()
      : DEFAULT_CONFIG.metadata.artist_name_locales,
    translate_artist_names_skip_latin: raw?.translate_artist_names_skip_latin ?? DEFAULT_CONFIG.metadata.translate_artist_names_skip_latin,
  };
}

function normalizeCatalogConfig(raw?: Partial<CatalogConfig>): CatalogConfig {
  // Env wins over stored config so a compose/TrueNAS deployment can force the
  // source without the UI (mirrors DISCOGENIUS_CATALOG_SOURCE / MB_LOCAL_HOST).
  // Env uses catalog-provider ids; config uses short UI values. Unset env keeps
  // the factory default (`servarr` / online Servarr Metadata) — wiping config
  // alone does not clear a set env override.
  const envSourceRaw = (process.env.DISCOGENIUS_CATALOG_SOURCE || "").trim();
  const envSource = envSourceRaw === "musicbrainz-local" || envSourceRaw === "musicbrainz"
    ? "musicbrainz"
    : envSourceRaw === "servarr-metadata" || envSourceRaw === "servarr"
      ? "servarr"
      : undefined;
  const rawSource = raw?.source === "musicbrainz" || raw?.source === "servarr" ? raw.source : undefined;

  const envHost = (
    process.env.DISCOGENIUS_MUSICBRAINZ_HOST ||
    process.env.MB_LOCAL_HOST ||
    ""
  ).trim();
  const rawHost = typeof raw?.musicbrainz_host === "string"
    ? raw.musicbrainz_host.trim()
    : "";
  const normalizedHost = normalizeMbHost(envHost || rawHost || DEFAULT_CONFIG.catalog.musicbrainz_host)
    || DEFAULT_CONFIG.catalog.musicbrainz_host;

  return {
    source: envSource ?? rawSource ?? DEFAULT_CONFIG.catalog.source,
    musicbrainz_host: normalizedHost,
  };
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * `convert_alac_to_flac` (2.29) wins while it is still stored: the stored row is
 * merged over defaults, and the next write drops the old key.
 */
function normalizeLosslessStorage(raw?: Partial<QualityConfig> & { convert_alac_to_flac?: unknown }): LosslessStorageValue {
  if (typeof raw?.convert_alac_to_flac === "boolean") return raw.convert_alac_to_flac ? "flac" : "off";
  if (raw?.lossless_storage === "off" || raw?.lossless_storage === "flac") return raw.lossless_storage;
  return DEFAULT_CONFIG.quality.lossless_storage ?? "flac";
}

function normalizeQualityConfig(raw?: Partial<QualityConfig>): QualityConfig {
  const audioQuality = raw?.audio_quality;
  const videoQuality = raw?.video_quality;

  return {
    audio_quality: audioQuality === "low" || audioQuality === "normal" || audioQuality === "high" || audioQuality === "max"
      ? audioQuality
      : DEFAULT_CONFIG.quality.audio_quality,
    video_quality: videoQuality === "sd" || videoQuality === "hd" || videoQuality === "fhd" || videoQuality === "uhd"
      ? videoQuality
      : DEFAULT_CONFIG.quality.video_quality,
    video_codec: raw?.video_codec === "vp9" || raw?.video_codec === "av1" ? raw.video_codec : DEFAULT_CONFIG.quality.video_codec,
    embed_cover: raw?.embed_cover ?? DEFAULT_CONFIG.quality.embed_cover,
    embed_lyrics: raw?.embed_lyrics ?? DEFAULT_CONFIG.quality.embed_lyrics,
    upgrade_existing_files: raw?.upgrade_existing_files ?? DEFAULT_CONFIG.quality.upgrade_existing_files,
    convert_video_mp4: raw?.convert_video_mp4 ?? DEFAULT_CONFIG.quality.convert_video_mp4,
    extract_flac: raw?.extract_flac ?? DEFAULT_CONFIG.quality.extract_flac,
    lossless_storage: normalizeLosslessStorage(raw),
    recompress_flac_level8: raw?.recompress_flac_level8 ?? DEFAULT_CONFIG.quality.recompress_flac_level8,
    flac_recompress_min_saving_percent: nonNegative(raw?.flac_recompress_min_saving_percent)
      ?? DEFAULT_CONFIG.quality.flac_recompress_min_saving_percent,
    flac_recompress_min_saving_kb: nonNegative(raw?.flac_recompress_min_saving_kb)
      ?? DEFAULT_CONFIG.quality.flac_recompress_min_saving_kb,
    file_pass_workers: Math.floor(nonNegative(raw?.file_pass_workers) ?? 0),
  };
}

function normalizeNamingConfig(raw?: Partial<NamingConfig> | null): NamingConfig {
  return { ...DEFAULT_CONFIG.naming, ...(raw || {}) };
}

/** People type 192.168.1.5:32400, as in the address bar of a browser. */
function serverAddress(typed: string): string {
  const address = typed.trim().replace(/\/+$/, "");
  return !address || /^https?:\/\//i.test(address) ? address : `http://${address}`;
}

function normalizeMediaServersConfig(
  raw: Partial<MediaServersConfig> | null | undefined,
  pathConfig: PathConfig,
): MediaServersConfig {
  const defaults = DEFAULT_CONFIG.media_servers!;
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  // 2.33 stored one pair of folder names per server. It becomes the three folders and is not saved again.
  const stored = (raw ?? {}) as Record<string, unknown>;
  const folder = (server: "plex" | "jellyfin", key: "music" | "spatial" | "video") => {
    const from = text(stored[`${server}_path_from`]);
    const to = text(stored[`${server}_path_to`]);
    const chosen = text(stored[`${server}_${key}_path`]);
    if (chosen || !from || !to) return chosen;
    const local = { music: Config.getMusicPath, spatial: Config.getSpatialPath, video: Config.getVideoPath }[key](pathConfig);
    return toRemoteFolder(local, [{ key, local: from, remote: to }]) ?? "";
  };
  return {
    plex_enabled: typeof raw?.plex_enabled === "boolean" ? raw.plex_enabled : defaults.plex_enabled,
    plex_url: serverAddress(text(raw?.plex_url)),
    plex_token: text(raw?.plex_token),
    plex_music_path: folder("plex", "music"),
    plex_spatial_path: folder("plex", "spatial"),
    plex_video_path: folder("plex", "video"),
    jellyfin_enabled: typeof raw?.jellyfin_enabled === "boolean" ? raw.jellyfin_enabled : defaults.jellyfin_enabled,
    jellyfin_url: serverAddress(text(raw?.jellyfin_url)),
    jellyfin_api_key: text(raw?.jellyfin_api_key),
    jellyfin_music_path: folder("jellyfin", "music"),
    jellyfin_spatial_path: folder("jellyfin", "spatial"),
    jellyfin_video_path: folder("jellyfin", "video"),
  };
}

function normalizeNotificationsConfig(raw?: Partial<NotificationsConfig> | null): NotificationsConfig {
  const config = { ...DEFAULT_CONFIG.notifications, ...(raw || {}) };
  return {
    ...config,
    service: PUSH_SERVICES.includes(config.service) ? config.service : DEFAULT_CONFIG.notifications.service,
    url: config.url.trim().replace(/\/+$/, ""),
    token: config.token.trim(),
  };
}

function normalizeConfig(config: Partial<DiscoGeniusConfig>): DiscoGeniusConfig {
  return {
    app: { ...DEFAULT_CONFIG.app, ...(config.app || {}) },
    backup: normalizeBackupConfig(config.backup),
    monitoring: normalizeMonitoringConfig(config.monitoring),
    filtering: normalizeFilteringConfig(config.filtering),
    path: { ...DEFAULT_CONFIG.path, ...(config.path || {}) },
    naming: normalizeNamingConfig(config.naming),
    metadata: normalizeMetadataConfig(config.metadata),
    quality: normalizeQualityConfig(config.quality),
    streaming: { ...DEFAULT_CONFIG.streaming, ...(config.streaming || {}) },
    catalog: normalizeCatalogConfig(config.catalog),
    media_servers: normalizeMediaServersConfig(config.media_servers, { ...DEFAULT_CONFIG.path, ...(config.path || {}) }),
    notifications: normalizeNotificationsConfig(config.notifications),
    account: { ...DEFAULT_CONFIG.account, ...(config.account || {}) },
  };
}

/**
 * The settings as SQLite has them now. Workers are separate threads and another
 * thread may have saved, so the rows are read every time; parsing them again is
 * only needed when they differ from the last read.
 */
function readStoredConfig(): DiscoGeniusConfig {
  let rows: Array<{ key: string; value: string }> = [];
  try {
    rows = db.prepare("SELECT key, value FROM config WHERE key >= 'settings.' AND key < 'settings/'").all() as typeof rows;
  } catch {
    // The table does not exist before the first boot has made it.
  }
  const stored = JSON.stringify(rows);
  if (lastRead?.stored === stored) return lastRead.config;

  const config: Record<string, any> = cloneConfig(DEFAULT_CONFIG);
  for (const row of rows) {
    const section = row.key.slice("settings.".length);
    try {
      if (section in DEFAULT_CONFIG) config[section] = { ...config[section], ...JSON.parse(row.value) };
    } catch {
      // An unreadable section falls back to its defaults.
    }
  }
  lastRead = { stored, config: normalizeConfig(config as DiscoGeniusConfig) };
  return lastRead.config;
}

export function readConfig(): DiscoGeniusConfig {
  return cloneConfig(readStoredConfig());
}

/**
 * Write config to database
 */
export function writeConfig(config: DiscoGeniusConfig): void {
  const normalized = normalizeConfig(config);
  try {
    const stmt = db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)");
    const run = db.transaction(() => {
      stmt.run("settings.app", JSON.stringify(normalized.app));
      stmt.run("settings.backup", JSON.stringify(normalized.backup));
      stmt.run("settings.monitoring", JSON.stringify(normalized.monitoring));
      stmt.run("settings.filtering", JSON.stringify(normalized.filtering));
      stmt.run("settings.path", JSON.stringify(normalized.path));
      stmt.run("settings.naming", JSON.stringify(normalized.naming));
      stmt.run("settings.metadata", JSON.stringify(normalized.metadata));
      stmt.run("settings.quality", JSON.stringify(normalized.quality));
      stmt.run("settings.streaming", JSON.stringify(normalized.streaming));
      stmt.run("settings.catalog", JSON.stringify(normalized.catalog));
      stmt.run("settings.media_servers", JSON.stringify(normalized.media_servers));
      stmt.run("settings.notifications", JSON.stringify(normalized.notifications));
      stmt.run("settings.account", JSON.stringify(normalized.account));
    });
    run();
    console.log("✅ Config saved to database");
  } catch (error) {
    console.error("❌ Error writing config to database:", error);
    throw error;
  }
}

/**
 * Get specific config section
 */
export function getConfigSection<K extends keyof DiscoGeniusConfig>(
  section: K
): DiscoGeniusConfig[K] {
  const value = readStoredConfig()[section];
  return value === undefined ? value : cloneConfig(value);
}

/**
 * Update specific config section
 */
export function updateConfig<K extends keyof DiscoGeniusConfig>(
  section: K,
  updates: Partial<DiscoGeniusConfig[K]>
): void {
  const config = readConfig();

  if (section === "backup") {
    config.backup = normalizeBackupConfig({
      ...config.backup,
      ...(updates as Partial<BackupConfig>),
    });
  } else if (section === "filtering") {
    config.filtering = normalizeFilteringConfig({
      ...config.filtering,
      ...(updates as Partial<FilteringConfig>),
    });
  } else if (section === "monitoring") {
    config.monitoring = normalizeMonitoringConfig({
      ...config.monitoring,
      ...(updates as Partial<MonitoringConfig>),
    });
  } else if (section === "metadata") {
    config.metadata = normalizeMetadataConfig({
      ...config.metadata,
      ...(updates as Partial<MetadataConfig>),
    });
  } else if (section === "quality") {
    config.quality = normalizeQualityConfig({
      ...config.quality,
      ...(updates as Partial<QualityConfig>),
    });
  } else if (section === "media_servers") {
    config.media_servers = normalizeMediaServersConfig({
      ...config.media_servers,
      ...(updates as Partial<MediaServersConfig>),
    }, config.path);
  } else {
    config[section] = {
      ...config[section],
      ...updates
    };
  }

  writeConfig(config);
}

const LIBRARY_PATH_DEFAULT_NAMES: Record<LibraryPathKey, string> = {
  music_path: "library/stereo-music",
  spatial_path: "library/spatial-music",
  video_path: "library/music-videos",
};

export class Config {
  /**
   * Resolve a path - handles relative paths by resolving to REPO_ROOT,
   * and Docker absolute paths (/downloads, /library)
   */
  static resolvePath(configuredPath: string, defaultName: string = 'downloads'): string {
    // If Docker, use absolute container paths
    if (process.env.DOCKER === 'true') {
      if (configuredPath.startsWith('/')) {
        return configuredPath;
      }
      return `/${defaultName}`;
    }

    // If already absolute, use as-is
    if (path.isAbsolute(configuredPath)) {
      return configuredPath;
    }

    // Resolve relative paths to REPO_ROOT
    return path.join(REPO_ROOT, configuredPath.replace(/^\.\//, ''));
  }

  /**
   * Get resolved download path
   */
  static getDownloadPath(): string {
    const configuredPath = process.env.DOWNLOAD_PATH || (process.env.DOCKER === 'true' ? '/downloads' : './downloads');
    return Config.resolvePath(configuredPath, 'downloads');
  }

  private static libraryPath(key: LibraryPathKey, pathConfig?: PathConfig): string {
    const defaultName = LIBRARY_PATH_DEFAULT_NAMES[key];
    const envOverride = process.env[LIBRARY_PATH_ENV_VARIABLES[key]]?.trim();
    if (envOverride) return Config.resolvePath(envOverride, defaultName);
    const configuredPath = (pathConfig ?? getConfigSection("path"))[key] || `/${defaultName}`;
    return Config.resolvePath(configuredPath, defaultName);
  }

  static getMusicPath(pathConfig?: PathConfig): string {
    return Config.libraryPath("music_path", pathConfig);
  }

  static getSpatialPath(pathConfig?: PathConfig): string {
    return Config.libraryPath("spatial_path", pathConfig);
  }

  static getVideoPath(pathConfig?: PathConfig): string {
    return Config.libraryPath("video_path", pathConfig);
  }

  static getLibraryPathEnvOverrides(): PathSettingsContract["env_overrides"] {
    const overrides: PathSettingsContract["env_overrides"] = {};
    for (const key of LIBRARY_PATH_KEYS) {
      const variable = LIBRARY_PATH_ENV_VARIABLES[key];
      if (process.env[variable]?.trim()) {
        overrides[key] = { variable, effective_path: Config.libraryPath(key) };
      }
    }
    return overrides;
  }

  static getAppConfig(): AppConfig {
    return getConfigSection("app");
  }

  static getBackupConfig(): BackupConfig {
    return getConfigSection("backup");
  }

  static getFilteringConfig(): FilteringConfig {
    return getConfigSection("filtering");
  }

  static getPathConfig(): PathConfig {
    return getConfigSection("path");
  }

  static getMetadataConfig(): MetadataConfig {
    return getConfigSection("metadata");
  }

  static getQualityConfig(): QualityConfig {
    return getConfigSection("quality");
  }

  static getStreamingConfig(): StreamingConfig {
    return getConfigSection("streaming") || {};
  }

  static getAccountConfig(): AccountConfig {
    return getConfigSection("account") || {};
  }

}

/**
 * Settings stereo ceiling. Download backends cap native requests to this;
 * missing config (unit tests, early bootstrap) behaves as max.
 */
export function configuredAudioQuality(): QualityConfig["audio_quality"] {
  try {
    const value = getConfigSection("quality").audio_quality;
    if (value === "low" || value === "normal" || value === "high" || value === "max") {
      return value;
    }
  } catch {
    // Config database is not always available in backend unit tests.
  }
  return "max";
}
