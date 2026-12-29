import {
  expectArray,
  expectBoolean,
  expectNullableString,
  expectNumber,
  expectOneOf,
  expectOptionalBoolean,
  expectOptionalNumber,
  expectOptionalOneOf,
  expectOptionalString,
  expectRecord,
  expectString,
} from "./runtime.js";

/** Which albums come with an artist you follow: their own, also shared ones, also others' albums they are on one song of. */
export const CREDITED_SCOPE_VALUES = ["primary_only", "release_credit", "release_and_track_credit"] as const;
export type CreditedScope = (typeof CREDITED_SCOPE_VALUES)[number];

export const COMPILATION_POLICY_CONTRACT_VALUES = ["original_discography", "fewest_albums"] as const;
export type CompilationPolicyContract = (typeof COMPILATION_POLICY_CONTRACT_VALUES)[number];
export const AUDIO_QUALITY_VALUES = ["low", "normal", "high", "max"] as const;
export type AudioQualityValue = (typeof AUDIO_QUALITY_VALUES)[number];
export const LOSSLESS_STORAGE_VALUES = ["off", "flac"] as const;
export type LosslessStorageValue = (typeof LOSSLESS_STORAGE_VALUES)[number];

export const CATALOG_SOURCE_VALUES = ["servarr", "musicbrainz"] as const;
export type CatalogSourceValue = (typeof CATALOG_SOURCE_VALUES)[number];

export const VIDEO_QUALITY_VALUES = ["sd", "hd", "fhd", "uhd"] as const;
export type VideoQualityValue = (typeof VIDEO_QUALITY_VALUES)[number];

export const VIDEO_CODEC_VALUES = ["h264", "vp9", "av1"] as const;
export type VideoCodecValue = (typeof VIDEO_CODEC_VALUES)[number];


export const VIDEO_FOLDER_LAYOUT_VALUES = ["separated", "inline", "inline_only"] as const;
export type VideoFolderLayoutValue = (typeof VIDEO_FOLDER_LAYOUT_VALUES)[number];

export const ALBUM_ARTIST_MODE_VALUES = ["plex_jellyfin", "picard"] as const;
export type AlbumArtistModeValue = (typeof ALBUM_ARTIST_MODE_VALUES)[number];

export const WRITE_AUDIO_TAGS_POLICY_VALUES = ["no", "new_files", "all_files", "sync"] as const;
export type WriteAudioTagsPolicyValue = (typeof WRITE_AUDIO_TAGS_POLICY_VALUES)[number];

export const VIDEO_THUMBNAIL_RESOLUTION_VALUES = [
  "origin",
  "640x360",
  "1280x720",
  "160x107",
  "480x320",
  "750x500",
  "1080x720",
] as const;
export type VideoThumbnailResolutionValue = (typeof VIDEO_THUMBNAIL_RESOLUTION_VALUES)[number];

export const ARTWORK_PREFERENCE_VALUES = ["canonical", "provider"] as const;
export type ArtworkPreferenceValue = (typeof ARTWORK_PREFERENCE_VALUES)[number];

export const BACKUP_RETENTION_COUNT_DEFAULT = 3;
export const BACKUP_RETENTION_COUNT_MIN = 1;
export const BACKUP_RETENTION_COUNT_MAX = 30;
export const BACKUP_RETENTION_DAYS_DEFAULT = 30;
export const BACKUP_RETENTION_DAYS_MIN = 0;
export const BACKUP_RETENTION_DAYS_MAX = 3650;

export interface BackupConfigContract {
  /** Max completed database backups to keep. */
  retention_count: number;
  /** Max age in days for completed backups; 0 disables age-based pruning. */
  retention_days: number;
}

export interface PublicAppConfigContract {
  acoustid_api_key?: string;
}

export interface AccountConfigContract {
  userId?: number;
  username?: string;
  firstName?: string | null;
  lastName?: string | null;
  fullName?: string | null;
  email?: string;
  countryCode?: string;
  picture?: string | null;
}

export interface QualityConfigContract {
  audio_quality: AudioQualityValue;
  video_quality: VideoQualityValue;
  video_codec: VideoCodecValue;
  embed_cover: boolean;
  embed_lyrics: boolean;
  upgrade_existing_files: boolean;
  convert_video_mp4?: boolean;
  extract_flac?: boolean;
  lossless_storage?: LosslessStorageValue;
  recompress_flac_level8?: boolean;
  flac_recompress_min_saving_percent?: number;
  flac_recompress_min_saving_kb?: number;
  file_pass_workers?: number;
}

export interface MetadataConfigContract {
  /** Preferred artwork origin; the other origin remains a fallback. */
  artwork_preference: ArtworkPreferenceValue;
  save_album_cover: boolean;
  album_cover_name: string;
  album_cover_resolution: "origin" | number;
  save_artist_picture: boolean;
  artist_picture_name: string;
  artist_picture_resolution: number | string;
  save_video_thumbnail: boolean;
  embed_video_thumbnail?: boolean;
  video_thumbnail_resolution: VideoThumbnailResolutionValue;
  save_lyrics: boolean;
  save_nfo: boolean;
  embed_album_review?: boolean;
  enable_fingerprinting: boolean;
  enable_discovery: boolean;
  write_tidal_url: boolean;
  write_audio_tags_policy?: WriteAudioTagsPolicyValue;
  embed_replaygain?: boolean;
  scrub_audio_tags?: boolean;
  /**
   * ALBUMARTIST spelling. `plex_jellyfin`: one primary artist, or Various Artists.
   * `picard`: the full release credit with MusicBrainz join phrases.
   */
  album_artist_mode?: AlbumArtistModeValue;
  /** Legacy. `true` migrates to album_artist_mode "picard". */
  full_album_artist_credit?: boolean;
  /** Write artist names from MusicBrainz locale aliases (Picard "translate artist names"). */
  translate_artist_names?: boolean;
  /** Locale preference for translated artist names, comma separated ("en,nl"). */
  artist_name_locales?: string;
  /** Keep names that are already in Latin script. */
  translate_artist_names_skip_latin?: boolean;
}

export interface CatalogConfigContract {
  source: CatalogSourceValue;
  musicbrainz_host: string;
}

export interface PathConfigContract {
  music_path: string;
  spatial_path: string;
  video_path: string;
  create_empty_artist_folders?: boolean;
  video_folder_layout?: VideoFolderLayoutValue;
  /** Downloads and conversions wait when a folder has less room than this. */
  minimum_free_space_gb: number;
}

export const LIBRARY_PATH_ENV_VARIABLES = {
  music_path: "MUSIC_PATH",
  spatial_path: "SPATIAL_PATH",
  video_path: "VIDEO_PATH",
} as const;
export type LibraryPathKey = keyof typeof LIBRARY_PATH_ENV_VARIABLES;
export const LIBRARY_PATH_KEYS = Object.keys(LIBRARY_PATH_ENV_VARIABLES) as LibraryPathKey[];

export interface LibraryPathEnvOverrideContract {
  variable: (typeof LIBRARY_PATH_ENV_VARIABLES)[LibraryPathKey];
  effective_path: string;
}

export interface PathSettingsContract extends PathConfigContract {
  env_overrides: Partial<Record<LibraryPathKey, LibraryPathEnvOverrideContract>>;
}

export interface NamingConfigContract {
  artist_folder: string;
  album_track_path_single: string;
  album_track_path_multi: string;
  video_file: string;
}

export interface FilteringConfigContract {
  include_album: boolean;
  include_single: boolean;
  include_ep: boolean;
  include_broadcast: boolean;
  include_other: boolean;
  include_compilation: boolean;
  include_soundtrack: boolean;
  include_live: boolean;
  include_remix: boolean;
  include_dj_mix: boolean;
  include_mixtape_street: boolean;
  include_demo: boolean;
  include_spokenword: boolean;
  include_interview: boolean;
  include_audiobook: boolean;
  include_audio_drama: boolean;
  include_field_recording: boolean;
  include_status_official: boolean;
  include_status_promotion: boolean;
  include_status_bootleg: boolean;
  include_status_pseudo_release: boolean;
  include_status_withdrawn: boolean;
  include_status_cancelled: boolean;
  include_status_expunged: boolean;
  include_spatial: boolean;
  include_videos: boolean;
  include_video_official: boolean;
  include_video_lyric: boolean;
  include_video_live: boolean;
  include_video_visualizer: boolean;
  include_video_official_audio: boolean;
  prefer_explicit: boolean;
  skip_single_versions: boolean;
  enable_redundancy_filter: boolean;
  compilation_policy: CompilationPolicyContract;
  credited_scope: CreditedScope;
  require_provider_availability: boolean;
}

interface CreditedAlbumCount {
  albums: number;
  files: number;
  bytes: number;
}

/** Albums that are only in the library because of a followed artist who is not its first artist. */
export interface CreditedAlbumsContract {
  /** Credited on the album, after the first artist. */
  shared: CreditedAlbumCount;
  /** Credited on a song only. */
  appearsOn: CreditedAlbumCount;
}

export interface MonitoringConfigContract {
  enabled: boolean;
  monitorNewArtists: boolean;
  removeUnmonitoredFiles: boolean;
  /** Days a deleted library file is kept; 0 deletes at once. */
  recycleBinDays: number;
  /** Optional custom recycle bin folder; empty uses .discogenius-recycle in each library. */
  recycleBinPath?: string;
  removeStrayFiles: boolean;
  lastCheckTimestamp?: string;
  checkInProgress?: boolean;
  progressArtistIndex?: number;
}

export interface MonitoringStatusResponseContract {
  running: boolean;
  checking: boolean;
  config: MonitoringConfigContract;
}

/** What "Remove unmonitored files" would do right now. */
export interface UnmonitoredFilesPreviewContract {
  files: number;
  bytes: number;
  /** Files that would go to another album that misses them, instead of being deleted. */
  movedFiles: number;
  folderCount: number;
  /** The first folders by name; `folderCount` counts all of them. */
  folders: Array<{ path: string; files: number; bytes: number }>;
}

export interface MonitoringConfigUpdateResponseContract {
  success: boolean;
  config: MonitoringConfigContract;
}

export const PUSH_SERVICES = ["ntfy", "gotify", "apprise"] as const;
export type PushService = typeof PUSH_SERVICES[number];

/** The token is write-only; reading tells whether one is saved. */
export interface NotificationsConfigContract {
  enabled: boolean;
  service: PushService;
  url: string;
  token_configured: boolean;
}

export type NotificationsConfigUpdateContract = Partial<Omit<NotificationsConfigContract, "token_configured"> & { token: string }>;

export function parseNotificationsConfigContract(value: unknown): NotificationsConfigContract {
  const record = expectRecord(value, "Notifications");
  const flag = (key: string) => expectBoolean(record[key], `notifications.${key}`);
  return {
    enabled: flag("enabled"),
    service: expectOneOf(record.service, PUSH_SERVICES, "notifications.service"),
    url: expectString(record.url, "notifications.url"),
    token_configured: flag("token_configured"),
  };
}

/** The token and the API key are write-only; reading tells whether one is saved. */
export interface MediaServersConfigContract {
  plex_enabled: boolean;
  plex_url: string;
  plex_token_configured: boolean;
  plex_music_path: string;
  plex_spatial_path: string;
  plex_video_path: string;
  jellyfin_enabled: boolean;
  jellyfin_url: string;
  jellyfin_api_key_configured: boolean;
  jellyfin_music_path: string;
  jellyfin_spatial_path: string;
  jellyfin_video_path: string;
}

export type MediaServersConfigUpdateContract = Partial<
  Omit<MediaServersConfigContract, "plex_token_configured" | "jellyfin_api_key_configured">
  & { plex_token: string; jellyfin_api_key: string }
>;

export const MEDIA_SERVERS = ["plex", "jellyfin"] as const;
export type MediaServer = typeof MEDIA_SERVERS[number];
export const MEDIA_SERVER_NAMES: Record<MediaServer, string> = { plex: "Plex", jellyfin: "Jellyfin" };
export const MEDIA_SERVER_FOLDERS = ["music", "spatial", "video"] as const;
export type MediaServerFolderKey = typeof MEDIA_SERVER_FOLDERS[number];

export interface MediaServerCheckContract {
  /** warning: connected, but no library of the server has the stereo or the spatial folder. */
  status: "ok" | "warning" | "error";
  message: string;
  /** Each Discogenius library in use, and the libraries of the server its folder is in. */
  folders: Array<{ key: MediaServerFolderKey; path: string; libraries: string[] }>;
  server_folders: Array<{ library: string; path: string }>;
}

export function parseMediaServersConfigContract(value: unknown): MediaServersConfigContract {
  const record = expectRecord(value, "Media servers");
  const text = (key: string) => expectString(record[key], `media_servers.${key}`);
  const flag = (key: string) => expectBoolean(record[key], `media_servers.${key}`);
  return {
    plex_enabled: flag("plex_enabled"),
    plex_url: text("plex_url"),
    plex_token_configured: flag("plex_token_configured"),
    plex_music_path: text("plex_music_path"),
    plex_spatial_path: text("plex_spatial_path"),
    plex_video_path: text("plex_video_path"),
    jellyfin_enabled: flag("jellyfin_enabled"),
    jellyfin_url: text("jellyfin_url"),
    jellyfin_api_key_configured: flag("jellyfin_api_key_configured"),
    jellyfin_music_path: text("jellyfin_music_path"),
    jellyfin_spatial_path: text("jellyfin_spatial_path"),
    jellyfin_video_path: text("jellyfin_video_path"),
  };
}

export const MEDIA_SERVER_COMPARISON_ITEM_KINDS = ["artist", "album"] as const;
export type MediaServerComparisonItemKind = typeof MEDIA_SERVER_COMPARISON_ITEM_KINDS[number];
export const MEDIA_SERVER_COMPARISON_REPORT_MAX_ITEMS = 200;

export interface MediaServerComparisonItemContract {
  kind: MediaServerComparisonItemKind;
  title: string;
}

export interface MediaServerComparisonReportContract {
  albums: number;
  split: MediaServerComparisonItemContract[];
  splitTotal: number;
  misidentified: MediaServerComparisonItemContract[];
  misidentifiedTotal: number;
  mixed: string[];
  mixedTotal: number;
  fixed: number;
  errors: string[];
  errorsTotal: number;
}

/** The last comparison of the server's albums with the library. */
export interface MediaServerComparisonContract {
  status: "never" | "running" | "done" | "failed";
  message: string;
  /** Number of split or misidentified items found in the last completed comparison. */
  repairableCount?: number;
  /** Structured comparison findings from the last completed comparison. */
  report?: MediaServerComparisonReportContract;
}

function parseMediaServerComparisonItemContract(value: unknown, label: string): MediaServerComparisonItemContract {
  const record = expectRecord(value, label);
  return {
    kind: expectOneOf(record.kind, MEDIA_SERVER_COMPARISON_ITEM_KINDS, `${label}.kind`),
    title: expectString(record.title, `${label}.title`),
  };
}

export function parseMediaServerComparisonReportContract(value: unknown): MediaServerComparisonReportContract {
  const record = expectRecord(value, "comparison.report");
  const split = expectArray(record.split, "comparison.report.split", (item, index) =>
    parseMediaServerComparisonItemContract(item, `comparison.report.split[${index}]`));
  const misidentified = expectArray(record.misidentified, "comparison.report.misidentified", (item, index) =>
    parseMediaServerComparisonItemContract(item, `comparison.report.misidentified[${index}]`));
  const mixed = expectArray(record.mixed, "comparison.report.mixed", (item, index) =>
    expectString(item, `comparison.report.mixed[${index}]`));
  const errors = expectArray(record.errors, "comparison.report.errors", (item, index) =>
    expectString(item, `comparison.report.errors[${index}]`));
  return {
    albums: expectNumber(record.albums, "comparison.report.albums"),
    split,
    splitTotal: record.splitTotal !== undefined
      ? expectNumber(record.splitTotal, "comparison.report.splitTotal")
      : split.length,
    misidentified,
    misidentifiedTotal: record.misidentifiedTotal !== undefined
      ? expectNumber(record.misidentifiedTotal, "comparison.report.misidentifiedTotal")
      : misidentified.length,
    mixed,
    mixedTotal: record.mixedTotal !== undefined
      ? expectNumber(record.mixedTotal, "comparison.report.mixedTotal")
      : mixed.length,
    fixed: expectNumber(record.fixed, "comparison.report.fixed"),
    errors,
    errorsTotal: record.errorsTotal !== undefined
      ? expectNumber(record.errorsTotal, "comparison.report.errorsTotal")
      : errors.length,
  };
}

export function parseMediaServerComparisonContract(value: unknown): MediaServerComparisonContract {
  const record = expectRecord(value, "Media server comparison");
  return {
    status: expectOneOf(record.status, ["never", "running", "done", "failed"], "comparison.status"),
    message: expectString(record.message, "comparison.message"),
    ...(record.repairableCount !== undefined
      ? { repairableCount: expectNumber(record.repairableCount, "comparison.repairableCount") }
      : {}),
    ...(record.report !== undefined
      ? { report: parseMediaServerComparisonReportContract(record.report) }
      : {}),
  };
}

/** The last playlist sync to a media server. */
export interface MediaServerPlaylistSyncContract {
  status: "never" | "running" | "done" | "failed";
  message: string;
}

export function parseMediaServerPlaylistSyncContract(value: unknown): MediaServerPlaylistSyncContract {
  const record = expectRecord(value, "Media server playlist sync");
  return {
    status: expectOneOf(record.status, ["never", "running", "done", "failed"], "playlistSync.status"),
    message: expectString(record.message, "playlistSync.message"),
  };
}

export function parseMediaServerCheckContract(value: unknown): MediaServerCheckContract {
  const record = expectRecord(value, "Media server check");
  return {
    status: expectOneOf(record.status, ["ok", "warning", "error"], "check.status"),
    message: expectString(record.message, "check.message"),
    folders: expectArray(record.folders, "check.folders", (item, index) => {
      const folder = expectRecord(item, `check.folders[${index}]`);
      return {
        key: expectOneOf(folder.key, MEDIA_SERVER_FOLDERS, `check.folders[${index}].key`),
        path: expectString(folder.path, `check.folders[${index}].path`),
        libraries: expectArray(folder.libraries, `check.folders[${index}].libraries`, (title) => expectString(title, `check.folders[${index}].libraries`)),
      };
    }),
    server_folders: expectArray(record.server_folders, "check.server_folders", (item, index) => {
      const folder = expectRecord(item, `check.server_folders[${index}]`);
      return {
        library: expectString(folder.library, `check.server_folders[${index}].library`),
        path: expectString(folder.path, `check.server_folders[${index}].path`),
      };
    }),
  };
}

function expectResolutionOrOrigin(value: unknown, label: string): "origin" | number {
  if (value === "origin") {
    return "origin";
  }

  return expectNumber(value, label);
}

function expectWholeDays(value: unknown, label: string): number {
  const days = expectNumber(value, label);
  if (!Number.isInteger(days) || days < 0 || days > 365) throw new Error(`${label} must be a whole number from 0 to 365`);
  return days;
}

function expectNumberOrString(value: unknown, label: string): number | string {
  if (typeof value === "string") {
    return value;
  }

  return expectNumber(value, label);
}

function expectWholeRange(value: unknown, min: number, max: number, label: string): number {
  const num = expectNumber(value, label);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`${label} must be a whole number from ${min} to ${max}`);
  }
  return num;
}

export function parseBackupConfigContract(value: unknown): BackupConfigContract {
  const record = expectRecord(value, "Backup config");
  return {
    retention_count: expectWholeRange(
      record.retention_count,
      BACKUP_RETENTION_COUNT_MIN,
      BACKUP_RETENTION_COUNT_MAX,
      "backup.retention_count",
    ),
    retention_days: expectWholeRange(
      record.retention_days,
      BACKUP_RETENTION_DAYS_MIN,
      BACKUP_RETENTION_DAYS_MAX,
      "backup.retention_days",
    ),
  };
}

export function parsePublicAppConfigContract(value: unknown): PublicAppConfigContract {
  const record = expectRecord(value, "App config");
  return {
    acoustid_api_key: expectOptionalString(record.acoustid_api_key, "app.acoustid_api_key"),
  };
}

export function parseAccountConfigContract(value: unknown): AccountConfigContract {
  const record = expectRecord(value, "Account config");
  return {
    userId: expectOptionalNumber(record.userId, "account.userId"),
    username: expectOptionalString(record.username, "account.username"),
    firstName: expectNullableString(record.firstName, "account.firstName"),
    lastName: expectNullableString(record.lastName, "account.lastName"),
    fullName: expectNullableString(record.fullName, "account.fullName"),
    email: expectOptionalString(record.email, "account.email"),
    countryCode: expectOptionalString(record.countryCode, "account.countryCode"),
    picture: expectNullableString(record.picture, "account.picture"),
  };
}

export function parseQualityConfigContract(value: unknown): QualityConfigContract {
  const record = expectRecord(value, "Quality config");
  return {
    audio_quality: expectOneOf(record.audio_quality, AUDIO_QUALITY_VALUES, "quality.audio_quality"),
    video_quality: expectOneOf(record.video_quality, VIDEO_QUALITY_VALUES, "quality.video_quality"),
    video_codec: expectOneOf(record.video_codec, VIDEO_CODEC_VALUES, "quality.video_codec"),
    embed_cover: expectBoolean(record.embed_cover, "quality.embed_cover"),
    embed_lyrics: expectBoolean(record.embed_lyrics, "quality.embed_lyrics"),
    upgrade_existing_files: expectBoolean(record.upgrade_existing_files, "quality.upgrade_existing_files"),
    convert_video_mp4: expectOptionalBoolean(record.convert_video_mp4, "quality.convert_video_mp4"),
    extract_flac: expectOptionalBoolean(record.extract_flac, "quality.extract_flac"),
    lossless_storage: expectOptionalOneOf(record.lossless_storage, LOSSLESS_STORAGE_VALUES, "quality.lossless_storage"),
    recompress_flac_level8: expectOptionalBoolean(record.recompress_flac_level8, "quality.recompress_flac_level8"),
    flac_recompress_min_saving_percent: expectOptionalNumber(
      record.flac_recompress_min_saving_percent,
      "quality.flac_recompress_min_saving_percent",
    ),
    flac_recompress_min_saving_kb: expectOptionalNumber(record.flac_recompress_min_saving_kb, "quality.flac_recompress_min_saving_kb"),
    file_pass_workers: expectOptionalNumber(record.file_pass_workers, "quality.file_pass_workers"),
  };
}

export function parseMetadataConfigContract(value: unknown): MetadataConfigContract {
  const record = expectRecord(value, "Metadata config");
  return {
    artwork_preference: expectOptionalOneOf(
      record.artwork_preference,
      ARTWORK_PREFERENCE_VALUES,
      "metadata.artwork_preference",
    ) ?? "canonical",
    save_album_cover: expectBoolean(record.save_album_cover, "metadata.save_album_cover"),
    album_cover_name: expectString(record.album_cover_name, "metadata.album_cover_name"),
    album_cover_resolution: expectResolutionOrOrigin(record.album_cover_resolution, "metadata.album_cover_resolution"),
    save_artist_picture: expectBoolean(record.save_artist_picture, "metadata.save_artist_picture"),
    artist_picture_name: expectString(record.artist_picture_name, "metadata.artist_picture_name"),
    artist_picture_resolution: expectNumberOrString(record.artist_picture_resolution, "metadata.artist_picture_resolution"),
    save_video_thumbnail: expectBoolean(record.save_video_thumbnail, "metadata.save_video_thumbnail"),
    embed_video_thumbnail: expectOptionalBoolean(record.embed_video_thumbnail, "metadata.embed_video_thumbnail"),
    video_thumbnail_resolution: expectOneOf(
      record.video_thumbnail_resolution,
      VIDEO_THUMBNAIL_RESOLUTION_VALUES,
      "metadata.video_thumbnail_resolution",
    ),
    save_lyrics: expectBoolean(record.save_lyrics, "metadata.save_lyrics"),
    save_nfo: expectBoolean(record.save_nfo, "metadata.save_nfo"),
    embed_album_review: expectOptionalBoolean(record.embed_album_review, "metadata.embed_album_review"),
    enable_fingerprinting: expectBoolean(record.enable_fingerprinting, "metadata.enable_fingerprinting"),
    enable_discovery: expectBoolean(record.enable_discovery, "metadata.enable_discovery"),
    write_tidal_url: expectBoolean(record.write_tidal_url, "metadata.write_tidal_url"),
    write_audio_tags_policy: expectOptionalOneOf(record.write_audio_tags_policy, WRITE_AUDIO_TAGS_POLICY_VALUES, "metadata.write_audio_tags_policy"),
    embed_replaygain: expectOptionalBoolean(record.embed_replaygain, "metadata.embed_replaygain"),
    scrub_audio_tags: expectOptionalBoolean(record.scrub_audio_tags, "metadata.scrub_audio_tags"),
    album_artist_mode: expectOptionalOneOf(record.album_artist_mode, ALBUM_ARTIST_MODE_VALUES, "metadata.album_artist_mode"),
    full_album_artist_credit: expectOptionalBoolean(record.full_album_artist_credit, "metadata.full_album_artist_credit"),
    translate_artist_names: expectOptionalBoolean(record.translate_artist_names, "metadata.translate_artist_names"),
    artist_name_locales: expectOptionalString(record.artist_name_locales, "metadata.artist_name_locales"),
    translate_artist_names_skip_latin: expectOptionalBoolean(record.translate_artist_names_skip_latin, "metadata.translate_artist_names_skip_latin"),
  };
}

export function parseCatalogConfigContract(value: unknown): CatalogConfigContract {
  const record = expectRecord(value, "Catalog config");
  return {
    source: expectOneOf(record.source, CATALOG_SOURCE_VALUES, "catalog.source"),
    musicbrainz_host: expectString(record.musicbrainz_host, "catalog.musicbrainz_host"),
  };
}

export function parsePathConfigContract(value: unknown): PathConfigContract {
  const record = expectRecord(value, "Path config");
  return {
    music_path: expectString(record.music_path, "path.music_path"),
    spatial_path: expectString(record.spatial_path, "path.spatial_path"),
    video_path: expectString(record.video_path, "path.video_path"),
    create_empty_artist_folders: expectOptionalBoolean(record.create_empty_artist_folders, "path.create_empty_artist_folders"),
    video_folder_layout: record.video_folder_layout !== undefined
      ? expectOneOf(record.video_folder_layout, VIDEO_FOLDER_LAYOUT_VALUES, "path.video_folder_layout")
      : undefined,
    minimum_free_space_gb: expectNumber(record.minimum_free_space_gb, "path.minimum_free_space_gb"),
  };
}

export function parsePathSettingsContract(value: unknown): PathSettingsContract {
  const record = expectRecord(value, "Path settings");
  const overrides = expectRecord(record.env_overrides, "path.env_overrides");
  const env_overrides: PathSettingsContract["env_overrides"] = {};
  for (const key of LIBRARY_PATH_KEYS) {
    if (overrides[key] === undefined) continue;
    const override = expectRecord(overrides[key], `path.env_overrides.${key}`);
    env_overrides[key] = {
      variable: expectOneOf(override.variable, [LIBRARY_PATH_ENV_VARIABLES[key]], `path.env_overrides.${key}.variable`),
      effective_path: expectString(override.effective_path, `path.env_overrides.${key}.effective_path`),
    };
  }
  return { ...parsePathConfigContract(record), env_overrides };
}

export function parseNamingConfigContract(value: unknown): NamingConfigContract {
  const record = expectRecord(value, "Naming config");
  return {
    artist_folder: expectString(record.artist_folder, "naming.artist_folder"),
    album_track_path_single: expectString(record.album_track_path_single, "naming.album_track_path_single"),
    album_track_path_multi: expectString(record.album_track_path_multi, "naming.album_track_path_multi"),
    video_file: expectString(record.video_file, "naming.video_file"),
  };
}

export function parseFilteringConfigContract(value: unknown): FilteringConfigContract {
  const record = expectRecord(value, "Curation config");
  return {
    include_album: expectBoolean(record.include_album, "curation.include_album"),
    include_single: expectBoolean(record.include_single, "curation.include_single"),
    include_ep: expectBoolean(record.include_ep, "curation.include_ep"),
    include_broadcast: expectBoolean(record.include_broadcast, "curation.include_broadcast"),
    include_other: expectBoolean(record.include_other, "curation.include_other"),
    include_compilation: expectBoolean(record.include_compilation, "curation.include_compilation"),
    include_soundtrack: expectBoolean(record.include_soundtrack, "curation.include_soundtrack"),
    include_live: expectBoolean(record.include_live, "curation.include_live"),
    include_remix: expectBoolean(record.include_remix, "curation.include_remix"),
    include_dj_mix: expectBoolean(record.include_dj_mix, "curation.include_dj_mix"),
    include_mixtape_street: expectBoolean(record.include_mixtape_street, "curation.include_mixtape_street"),
    include_demo: expectBoolean(record.include_demo, "curation.include_demo"),
    include_spokenword: expectBoolean(record.include_spokenword, "curation.include_spokenword"),
    include_interview: expectBoolean(record.include_interview, "curation.include_interview"),
    include_audiobook: expectBoolean(record.include_audiobook, "curation.include_audiobook"),
    include_audio_drama: expectBoolean(record.include_audio_drama, "curation.include_audio_drama"),
    include_field_recording: expectBoolean(record.include_field_recording, "curation.include_field_recording"),
    include_status_official: expectBoolean(record.include_status_official, "curation.include_status_official"),
    include_status_promotion: expectBoolean(record.include_status_promotion, "curation.include_status_promotion"),
    include_status_bootleg: expectBoolean(record.include_status_bootleg, "curation.include_status_bootleg"),
    include_status_pseudo_release: expectBoolean(record.include_status_pseudo_release, "curation.include_status_pseudo_release"),
    include_status_withdrawn: expectBoolean(record.include_status_withdrawn, "curation.include_status_withdrawn"),
    include_status_cancelled: expectBoolean(record.include_status_cancelled, "curation.include_status_cancelled"),
    include_status_expunged: expectBoolean(record.include_status_expunged, "curation.include_status_expunged"),
    include_spatial: expectBoolean(record.include_spatial, "curation.include_spatial"),
    include_videos: expectBoolean(record.include_videos, "curation.include_videos"),
    include_video_official: expectBoolean(record.include_video_official, "curation.include_video_official"),
    include_video_lyric: expectBoolean(record.include_video_lyric, "curation.include_video_lyric"),
    include_video_live: expectBoolean(record.include_video_live, "curation.include_video_live"),
    include_video_visualizer: expectBoolean(record.include_video_visualizer, "curation.include_video_visualizer"),
    include_video_official_audio: expectBoolean(
      record.include_video_official_audio,
      "curation.include_video_official_audio",
    ),
    prefer_explicit: expectBoolean(record.prefer_explicit, "curation.prefer_explicit"),
    skip_single_versions: expectBoolean(record.skip_single_versions, "curation.skip_single_versions"),
    enable_redundancy_filter: expectBoolean(record.enable_redundancy_filter, "curation.enable_redundancy_filter"),
    compilation_policy: record.compilation_policy === undefined
      ? "original_discography"
      : expectOneOf(record.compilation_policy, COMPILATION_POLICY_CONTRACT_VALUES, "curation.compilation_policy"),
    credited_scope: expectOneOf(record.credited_scope, CREDITED_SCOPE_VALUES, "curation.credited_scope"),
    require_provider_availability: expectBoolean(record.require_provider_availability, "curation.require_provider_availability"),
  };
}

export function parseMonitoringConfigContract(value: unknown): MonitoringConfigContract {
  const record = expectRecord(value, "Monitoring config");
  return {
    enabled: expectBoolean(record.enabled, "monitoring.enabled"),
    monitorNewArtists: expectBoolean(record.monitorNewArtists, "monitoring.monitorNewArtists"),
    removeUnmonitoredFiles: expectBoolean(record.removeUnmonitoredFiles, "monitoring.removeUnmonitoredFiles"),
    recycleBinDays: expectWholeDays(record.recycleBinDays, "monitoring.recycleBinDays"),
    recycleBinPath: expectOptionalString(record.recycleBinPath, "monitoring.recycleBinPath"),
    removeStrayFiles: expectBoolean(record.removeStrayFiles, "monitoring.removeStrayFiles"),
    lastCheckTimestamp: expectOptionalString(record.lastCheckTimestamp, "monitoring.lastCheckTimestamp"),
    checkInProgress: expectOptionalBoolean(record.checkInProgress, "monitoring.checkInProgress"),
    progressArtistIndex: expectOptionalNumber(record.progressArtistIndex, "monitoring.progressArtistIndex"),
  };
}

export function parseMonitoringStatusResponseContract(value: unknown): MonitoringStatusResponseContract {
  const record = expectRecord(value, "Monitoring status");
  return {
    running: expectBoolean(record.running, "monitoringStatus.running"),
    checking: expectBoolean(record.checking, "monitoringStatus.checking"),
    config: parseMonitoringConfigContract(record.config),
  };
}

export function parseMonitoringConfigUpdateResponseContract(value: unknown): MonitoringConfigUpdateResponseContract {
  const record = expectRecord(value, "Monitoring update response");
  return {
    success: expectBoolean(record.success, "monitoringUpdate.success"),
    config: parseMonitoringConfigContract(record.config),
  };
}
