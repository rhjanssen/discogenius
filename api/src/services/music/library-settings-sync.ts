/**
 * Collapse global Settings onto the fixed Stereo / Spatial / Video libraries.
 *
 * Until users can define their own libraries (Lidarr-style), the product surface
 * is intentionally small:
 *   - Settings → Audio quality  → Stereo library quality profile (preferred max)
 *   - Settings → Spatial toggle → Spatial library enabled (Atmos planning)
 *
 * Stereo quality is one ladder for every setting. Profiles share the same
 * allowed formats and preference order (hi-res → lossless → lossy). Settings
 * only picks the preferred maximum (cutoff) and whether to keep chasing above
 * it; lower rungs always remain valid fallbacks (SoundCloud / YouTube Music).
 *
 * Download backends (tiddl) still read `quality.audio_quality` as a delivery
 * ceiling; acquisition planning reads the library profile.
 */
import type Database from "better-sqlite3";
import type { QualityConfig } from "../config/config.js";

export type StereoAudioQuality = QualityConfig["audio_quality"];

const STEREO_LIBRARY_NAME = "Stereo";
export const SPATIAL_LIBRARY_NAME = "Spatial";
const VIDEO_LIBRARY_NAME = "Video";

export function libraryNameForSlot(slot: "stereo" | "spatial" | "video"): string {
  return { stereo: STEREO_LIBRARY_NAME, spatial: SPATIAL_LIBRARY_NAME, video: VIDEO_LIBRARY_NAME }[slot];
}

/** Settings audio_quality value → quality_profiles.name */
export function stereoQualityProfileName(audioQuality: StereoAudioQuality): string {
  switch (audioQuality) {
    case "max":
      return "Max Quality";
    case "high":
      return "High Quality";
    case "normal":
      return "Normal Quality";
    case "low":
      return "Low Quality";
    default:
      return "Max Quality";
  }
}

/** Ensure the four stereo tiers + Spatial + Video profiles exist with stable definitions. */
export function ensureDefaultQualityProfiles(db: Database.Database): void {
  // Production quality_profiles still carries legacy upgrade_allowed/items;
  // domain-v41 (contract fixtures) does not. Write only columns that exist.
  const columns = new Set(
    (db.prepare("PRAGMA table_info(quality_profiles)").all() as Array<{ name: string }>)
      .map((row) => row.name),
  );
  const hasUpgradeAllowed = columns.has("upgrade_allowed");
  const hasItems = columns.has("items");

  const insertColumns = [
    "name",
    ...(hasUpgradeAllowed ? ["upgrade_allowed"] : []),
    "cutoff",
    ...(hasItems ? ["items"] : []),
    "allowed_source_formats",
    "preference_order",
    "continue_upgrades",
    "fallback_policy",
    "output_format",
    "transcode_policy",
  ];
  const placeholders = insertColumns.map(() => "?").join(", ");
  const updateAssignments = insertColumns
    .filter((column) => column !== "name")
    .map((column) => `${column} = excluded.${column}`)
    .concat("updated_at = CURRENT_TIMESTAMP")
    .join(", ");
  const upsert = db.prepare(`
    INSERT INTO quality_profiles (${insertColumns.join(", ")})
    VALUES (${placeholders})
    ON CONFLICT(name) DO UPDATE SET ${updateAssignments}
  `);

  // Shared stereo ladder. Only cutoff / continue_upgrades / output_format differ.
  const stereoAllowed = JSON.stringify(["hires-lossless", "lossless", "lossy"]);
  const stereoPreference = JSON.stringify(["hires-lossless", "lossless", "lossy"]);

  const row = (
    name: string,
    upgradeAllowed: number,
    cutoff: string,
    items: string,
    allowed: string,
    preference: string,
    continueUpgrades: number,
    fallback: string,
    outputFormat: string,
    transcode: string,
  ): unknown[] => {
    const values: unknown[] = [name];
    if (hasUpgradeAllowed) values.push(upgradeAllowed);
    values.push(cutoff);
    if (hasItems) values.push(items);
    values.push(allowed, preference, continueUpgrades, fallback, outputFormat, transcode);
    return values;
  };

  // Max — preferred maximum is hi-res; keep ranking every rung above cutoff.
  upsert.run(...row(
    "Max Quality",
    1,
    "hires-lossless",
    JSON.stringify(["HIRES_LOSSLESS", "LOSSLESS"]),
    stereoAllowed,
    stereoPreference,
    1,
    "best_allowed",
    JSON.stringify({ codec: "preserve", lossless: true }),
    "preserve",
  ));
  // High — target = 16-bit lossless. 24-bit that arrives anyway (Apple ALAC at
  // 24/48) is conformed to 16/44.1 on import and by CheckUpgrades.
  upsert.run(...row(
    "High Quality",
    1,
    "lossless",
    JSON.stringify(["LOSSLESS"]),
    stereoAllowed,
    stereoPreference,
    0,
    "best_allowed",
    JSON.stringify({ codec: "preserve", lossless: true }),
    "preserve",
  ));
  // Normal — leftover lossless converts to Opus 160. Native AAC/Opus/Vorbis is kept.
  upsert.run(...row(
    "Normal Quality",
    0,
    "lossy",
    JSON.stringify(["LOSSLESS"]),
    stereoAllowed,
    stereoPreference,
    0,
    "best_allowed",
    JSON.stringify({ codec: "opus", lossless: false, bitrate: 160000 }),
    "transcode_allowed",
  ));
  // Low — leftover lossless converts to Opus 96.
  upsert.run(...row(
    "Low Quality",
    0,
    "lossy",
    JSON.stringify(["HIRES_LOSSLESS", "LOSSLESS"]),
    stereoAllowed,
    stereoPreference,
    0,
    "best_allowed",
    JSON.stringify({ codec: "opus", lossless: false, bitrate: 96000 }),
    "transcode_allowed",
  ));
  upsert.run(...row(
    "Spatial",
    1,
    "spatial",
    JSON.stringify([]),
    JSON.stringify(["spatial"]),
    JSON.stringify(["spatial"]),
    1,
    "unavailable",
    JSON.stringify({ spatial: true }),
    "preserve",
  ));
  upsert.run(...row(
    "Video",
    1,
    "video",
    JSON.stringify([]),
    JSON.stringify(["video"]),
    JSON.stringify(["video"]),
    0,
    "unavailable",
    JSON.stringify({ video: true }),
    "preserve",
  ));
}

function profileIdByName(db: Database.Database, name: string): number | null {
  const row = db.prepare(`SELECT id FROM quality_profiles WHERE name = ? LIMIT 1`).get(name) as
    | { id: number }
    | undefined;
  return row?.id ?? null;
}

/** Following an artist reaches only the libraries that are on, so one that is turned on takes over who Stereo follows. */
function switchLibrary(db: Database.Database, name: string, qualityProfileId: number, enabled: boolean): void {
  const turnedOn = enabled && db.prepare("SELECT 1 FROM Libraries WHERE name = ? AND enabled = 0").get(name) !== undefined;
  db.prepare(`
    UPDATE Libraries SET quality_profile_id = ?, enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE name = ?
  `).run(qualityProfileId, enabled ? 1 : 0, name);
  if (!turnedOn) return;

  const stereoArtists = `
    FROM LibraryArtists stereo JOIN Libraries library ON library.id = stereo.library_id WHERE library.name = '${STEREO_LIBRARY_NAME}'
  `;
  db.prepare(`
    DELETE FROM LibraryArtists
    WHERE library_id = (SELECT id FROM Libraries WHERE name = ?)
      AND library_origin IS NOT 'album'
      AND artist_metadata_id NOT IN (SELECT stereo.artist_metadata_id ${stereoArtists})
  `).run(name);
  db.prepare(`
    INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, credited_scope, path, library_origin, metadata_status)
    SELECT (SELECT id FROM Libraries WHERE name = ?), stereo.artist_metadata_id, stereo.policy, stereo.credited_scope,
      stereo.path, stereo.library_origin, stereo.metadata_status
    ${stereoArtists} AND stereo.library_origin IS NOT 'album'
    ON CONFLICT(library_id, artist_metadata_id) DO UPDATE SET
      policy = excluded.policy, credited_scope = excluded.credited_scope, updated_at = CURRENT_TIMESTAMP
  `).run(name);
}

/**
 * Apply Settings quality + spatial toggle onto the fixed Stereo / Spatial libraries.
 *
 * Safe to call on every config write and after bootstrap. No-ops when libraries
 * have not been created yet.
 */
export function applyLibrarySettingsFromConfig(
  db: Database.Database,
  input: {
    audioQuality: StereoAudioQuality;
    includeSpatial: boolean;
    includeVideos?: boolean;
  },
): {
  stereoProfileId: number | null;
  stereoProfileName: string;
  spatialEnabled: boolean;
  videoEnabled: boolean;
} {
  ensureDefaultQualityProfiles(db);
  const includeVideos = input.includeVideos ?? true;

  const stereoProfileName = stereoQualityProfileName(input.audioQuality);
  const stereoProfileId = profileIdByName(db, stereoProfileName);
  const spatialProfileId = profileIdByName(db, "Spatial");
  const videoProfileId = profileIdByName(db, "Video");

  if (stereoProfileId != null) {
    db.prepare(`
      UPDATE Libraries
      SET quality_profile_id = ?, updated_at = CURRENT_TIMESTAMP
      WHERE name = ?
    `).run(stereoProfileId, STEREO_LIBRARY_NAME);
  }

  // Spatial has no quality ladder — only provider preference later.
  if (spatialProfileId != null) switchLibrary(db, SPATIAL_LIBRARY_NAME, spatialProfileId, input.includeSpatial);
  if (videoProfileId != null) switchLibrary(db, VIDEO_LIBRARY_NAME, videoProfileId, includeVideos);

  return {
    stereoProfileId,
    stereoProfileName,
    spatialEnabled: input.includeSpatial,
    videoEnabled: includeVideos,
  };
}
