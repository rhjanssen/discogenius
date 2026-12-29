import path from "node:path";
import type {
  AccountConfigContract,
  BackupConfigContract,
  CatalogConfigContract,
  FilteringConfigContract,
  MetadataConfigContract,
  MonitoringConfigContract,
  NamingConfigContract,
  PathConfigContract,
  PublicAppConfigContract,
  QualityConfigContract,
} from "./config.js";
import {
  parseAccountConfigContract,
  parseBackupConfigContract,
  parseCatalogConfigContract,
  parseFilteringConfigContract,
  parseMetadataConfigContract,
  parseMonitoringConfigContract,
  parseNamingConfigContract,
  parsePathConfigContract,
  parsePublicAppConfigContract,
  parseQualityConfigContract,
} from "./config.js";
import { LIBRARY_PATH_ENV_VARIABLES, LIBRARY_PATH_KEYS, type LibraryPathKey } from "./config.js";
import { expectRecord } from "./runtime.js";
import { RequestValidationError } from "../utils/request-validation.js";

const ACCOUNT_UPDATE_KEYS = [
  "userId",
  "username",
  "firstName",
  "lastName",
  "fullName",
  "email",
  "countryCode",
  "picture",
] as const satisfies readonly (keyof AccountConfigContract)[];

const APP_UPDATE_KEYS = [
  "acoustid_api_key",
] as const satisfies readonly (keyof PublicAppConfigContract)[];

const BACKUP_UPDATE_KEYS = [
  "retention_count",
  "retention_days",
] as const satisfies readonly (keyof BackupConfigContract)[];

const QUALITY_UPDATE_KEYS = [
  "audio_quality",
  "video_quality",
  "video_codec",
  "embed_cover",
  "embed_lyrics",
  "upgrade_existing_files",
  "convert_video_mp4",
  "extract_flac",
  "lossless_storage",
  "recompress_flac_level8",
  "flac_recompress_min_saving_percent",
  "flac_recompress_min_saving_kb",
  "file_pass_workers",
] as const satisfies readonly (keyof QualityConfigContract)[];

const CATALOG_UPDATE_KEYS = [
  "source",
  "musicbrainz_host",
] as const satisfies readonly (keyof CatalogConfigContract)[];

const METADATA_UPDATE_KEYS = [
  "artwork_preference",
  "save_album_cover",
  "album_cover_name",
  "album_cover_resolution",
  "save_artist_picture",
  "artist_picture_name",
  "artist_picture_resolution",
  "save_video_thumbnail",
  "embed_video_thumbnail",
  "video_thumbnail_resolution",
  "save_lyrics",
  "save_nfo",
  "embed_album_review",
  "enable_fingerprinting",
  "enable_discovery",
  "write_tidal_url",
  "write_audio_tags_policy",
  "embed_replaygain",
  "scrub_audio_tags",
  "album_artist_mode",
  "full_album_artist_credit",
  "translate_artist_names",
  "artist_name_locales",
  "translate_artist_names_skip_latin",
] as const satisfies readonly (keyof MetadataConfigContract)[];

const PATH_UPDATE_KEYS = [
  "music_path",
  "spatial_path",
  "video_path",
  "create_empty_artist_folders",
  "video_folder_layout",
  "minimum_free_space_gb",
] as const satisfies readonly (keyof PathConfigContract)[];

const NAMING_UPDATE_KEYS = [
  "artist_folder",
  "album_track_path_single",
  "album_track_path_multi",
  "video_file",
] as const satisfies readonly (keyof NamingConfigContract)[];

const FILTERING_UPDATE_KEYS = [
  "include_album",
  "include_single",
  "include_ep",
  "include_broadcast",
  "include_other",
  "include_compilation",
  "include_soundtrack",
  "include_live",
  "include_remix",
  "include_dj_mix",
  "include_mixtape_street",
  "include_demo",
  "include_spokenword",
  "include_interview",
  "include_audiobook",
  "include_audio_drama",
  "include_field_recording",
  "include_status_official",
  "include_status_promotion",
  "include_status_bootleg",
  "include_status_pseudo_release",
  "include_status_withdrawn",
  "include_status_cancelled",
  "include_status_expunged",
  "include_spatial",
  "include_videos",
  "include_video_official",
  "include_video_lyric",
  "include_video_live",
  "include_video_visualizer",
  "include_video_official_audio",
  "prefer_explicit",
  "skip_single_versions",
  "enable_redundancy_filter",
  "compilation_policy",
  "credited_scope",
  "require_provider_availability",
] as const satisfies readonly (keyof FilteringConfigContract)[];

const MONITORING_UPDATE_KEYS = [
  "enabled",
  "monitorNewArtists",
  "removeUnmonitoredFiles",
  "recycleBinDays",
  "recycleBinPath",
  "removeStrayFiles",
] as const satisfies readonly (keyof MonitoringConfigContract)[];

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function ensureAllowedKeys(record: Record<string, unknown>, allowedKeys: readonly string[], label: string): void {
  const unsupported = Object.keys(record).filter((key) => !allowedKeys.includes(key));
  if (unsupported.length > 0) {
    throw new RequestValidationError(
      `${label} contains unsupported field${unsupported.length === 1 ? "" : "s"}: ${unsupported.join(", ")}`,
    );
  }
}

function parsePartialUpdate<T extends object, K extends keyof T>(
  value: unknown,
  current: T,
  allowedKeys: readonly K[],
  parser: (value: unknown) => T,
  label: string,
): Partial<T> {
  let record: Record<string, unknown>;

  try {
    record = expectRecord(value, label);
  } catch (error) {
    throw new RequestValidationError(error instanceof Error ? error.message : `${label} must be a JSON object`);
  }

  ensureAllowedKeys(record, allowedKeys as readonly string[], label);

  const merged: Record<string, unknown> = { ...(current as Record<string, unknown>) };
  for (const key of allowedKeys) {
    if (hasOwn(record, key as string)) {
      merged[key as string] = record[key as string];
    }
  }

  let parsed: T;
  try {
    parsed = parser(merged);
  } catch (error) {
    throw new RequestValidationError(error instanceof Error ? error.message : `${label} is invalid`);
  }

  const updates: Partial<T> = {};
  for (const key of allowedKeys) {
    if (hasOwn(record, key as string)) {
      updates[key] = parsed[key];
    }
  }

  return updates;
}

export function parseAccountConfigUpdate(
  value: unknown,
  current: AccountConfigContract,
): Partial<AccountConfigContract> {
  return parsePartialUpdate(value, current, ACCOUNT_UPDATE_KEYS, parseAccountConfigContract, "Account config update");
}

export function parseBackupConfigUpdate(
  value: unknown,
  current: BackupConfigContract,
): Partial<BackupConfigContract> {
  return parsePartialUpdate(value, current, BACKUP_UPDATE_KEYS, parseBackupConfigContract, "Backup config update");
}

export function parsePublicAppConfigUpdate(
  value: unknown,
  current: PublicAppConfigContract,
): Partial<PublicAppConfigContract> {
  const record = expectRecord(value, "App config update");
  ensureAllowedKeys(record, APP_UPDATE_KEYS, "App config update");

  const normalizedValue = {
    ...record,
    acoustid_api_key: hasOwn(record, "acoustid_api_key")
      ? record.acoustid_api_key === null || record.acoustid_api_key === undefined
        ? undefined
        : typeof record.acoustid_api_key === "string"
          ? record.acoustid_api_key.trim() || undefined
          : record.acoustid_api_key
      : undefined,
  };

  return parsePartialUpdate(normalizedValue, current, APP_UPDATE_KEYS, parsePublicAppConfigContract, "App config update");
}

export function parseQualityConfigUpdate(
  value: unknown,
  current: QualityConfigContract,
): Partial<QualityConfigContract> {
  return parsePartialUpdate(value, current, QUALITY_UPDATE_KEYS, parseQualityConfigContract, "Quality config update");
}

export function parseMetadataConfigUpdate(
  value: unknown,
  current: MetadataConfigContract,
): Partial<MetadataConfigContract> {
  return parsePartialUpdate(value, current, METADATA_UPDATE_KEYS, parseMetadataConfigContract, "Metadata config update");
}

export function parseCatalogConfigUpdate(
  value: unknown,
  current: CatalogConfigContract,
): Partial<CatalogConfigContract> {
  return parsePartialUpdate(value, current, CATALOG_UPDATE_KEYS, parseCatalogConfigContract, "Catalog config update");
}

export function parsePathConfigUpdate(
  value: unknown,
  current: PathConfigContract,
  envOverriddenKeys: readonly LibraryPathKey[],
): Partial<PathConfigContract> {
  const updates = parsePartialUpdate(value, current, PATH_UPDATE_KEYS, parsePathConfigContract, "Path config update");
  for (const key of LIBRARY_PATH_KEYS) {
    const next = updates[key];
    if (next === undefined || next === current[key]) continue;
    if (envOverriddenKeys.includes(key)) {
      throw new RequestValidationError(`${key} is set by the ${LIBRARY_PATH_ENV_VARIABLES[key]} environment variable and cannot be changed here`);
    }
    if (!path.isAbsolute(next)) {
      throw new RequestValidationError(`${key} must be an absolute path`);
    }
  }
  if (updates.minimum_free_space_gb !== undefined && updates.minimum_free_space_gb < 0) {
    throw new RequestValidationError("minimum_free_space_gb cannot be less than 0");
  }
  return updates;
}

export function parseNamingConfigUpdate(
  value: unknown,
  current: NamingConfigContract,
): Partial<NamingConfigContract> {
  return parsePartialUpdate(value, current, NAMING_UPDATE_KEYS, parseNamingConfigContract, "Naming config update");
}

export function parseFilteringConfigUpdate(
  value: unknown,
  current: FilteringConfigContract,
): Partial<FilteringConfigContract> {
  return parsePartialUpdate(value, current, FILTERING_UPDATE_KEYS, parseFilteringConfigContract, "Curation config update");
}

export function parseMonitoringConfigUpdate(
  value: unknown,
  current: MonitoringConfigContract,
): Partial<MonitoringConfigContract> {
  const updates = parsePartialUpdate(value, current, MONITORING_UPDATE_KEYS, parseMonitoringConfigContract, "Monitoring config update");
  if (updates.recycleBinPath !== undefined) {
    const trimmed = updates.recycleBinPath.trim();
    if (trimmed && !path.isAbsolute(trimmed)) {
      throw new RequestValidationError("recycleBinPath must be an absolute path");
    }
    updates.recycleBinPath = trimmed;
  }
  return updates;
}
