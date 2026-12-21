import { artistLocaleAliasesPending } from "../metadata/artist-locale-names.js";
import path from "path";
import fs from "fs";
import { db } from "../../database.js";
import { capPathComponent, cleanPathSegment, resolveArtistFolder, resolveArtistFolderFromRecord } from "../config/naming.js";
import { Config } from "../config/config.js";
import { isCaseInsensitivePath, normalizeComparablePath, renameToCanonicalCase, sameDirectoryEntry } from "../mediafiles/path-utils.js";
import { extractNamingMbid } from "../mediafiles/import-discovery.js";

type ArtistFolderSeed = {
  artistId?: string | number | null;
  artistName: string;
  artistMbId?: string | null;
  artistDisambiguation?: string | null;
  existingPath?: string | null;
};

export type ArtistPathConflict = {
  artistId: string;
  artistName: string;
  path: string;
  relation: "same" | "parent" | "child";
};

function isSameCanonicalArtist(existing: { metadata_id: number; mbid?: string | null }, artistId?: string | number | null, artistMbId?: string | null): boolean {
  if (artistId != null) {
    if (String(existing.metadata_id) === String(artistId)) return true;
    if (existing.mbid && String(existing.mbid) === String(artistId)) return true;
  }

  return Boolean(artistMbId && existing.mbid && String(existing.mbid) === String(artistMbId));
}

function artistPathExistsForOtherArtist(candidatePath: string, artistId?: string | number | null, artistMbId?: string | null): boolean {
  const existing = db.prepare(`
    SELECT metadata.id AS metadata_id, metadata.mbid
    FROM LibraryArtists membership
    JOIN ArtistMetadata metadata ON metadata.id = membership.artist_metadata_id
    WHERE membership.path = ?
    LIMIT 1
  `).get(candidatePath) as
    { metadata_id: number; mbid?: string | null } | undefined;
  if (!existing) return false;
  return !isSameCanonicalArtist(existing, artistId, artistMbId);
}

function artistPathConflictsForOtherArtist(candidatePath: string, artistId?: string | number | null, artistMbId?: string | null): boolean {
  if (artistPathExistsForOtherArtist(candidatePath, artistId, artistMbId)) {
    return true;
  }

  return findArtistPathConflict(candidatePath, artistId, artistMbId) !== null;
}

function splitArtistPath(pathValue: string): string[] {
  return String(pathValue || "")
    .split(/[\\/]+/g)
    .map((segment) => cleanPathSegment(segment))
    .filter(Boolean);
}

function buildDisambiguatedArtistPath(basePath: string, segmentIndex: number, suffix: string): string {
  const segments = splitArtistPath(basePath);
  if (segments.length === 0) {
    return basePath;
  }

  const targetIndex = Math.max(0, Math.min(segmentIndex, segments.length - 1));
  segments[targetIndex] = `${segments[targetIndex]} ${suffix}`;
  return path.join(...segments);
}

function resolveCollisionSuffixes(seed: ArtistFolderSeed): string[] {
  const disambiguation = cleanPathSegment(String(seed.artistDisambiguation || "").trim());
  const suffixes: string[] = [];
  if (disambiguation) {
    suffixes.push(`(${disambiguation})`);
  }

  for (let index = 1; index < 100; index += 1) {
    suffixes.push(`(${index})`);
  }

  return suffixes;
}

/** Split a root-relative artist folder without renaming it: an existing folder keeps its exact name. */
function artistFolderSegments(rawPath: string): string[] {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) {
    throw new Error("Artist path must not be empty");
  }

  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new Error("Artist path must be relative to the configured library roots");
  }

  return trimmed.split(/[\\/]+/g).filter((segment) => segment && segment !== "." && segment !== "..");
}

function joinArtistFolder(segments: string[]): string {
  if (segments.length === 0) {
    throw new Error("Artist path must contain at least one valid folder segment");
  }
  return path.join(...segments);
}

export function storedArtistFolder(storedPath: string): string {
  return joinArtistFolder(artistFolderSegments(storedPath));
}

export function normalizeArtistFolderInput(rawPath: string): string {
  return joinArtistFolder(artistFolderSegments(rawPath)
    .map((segment) => capPathComponent(cleanPathSegment(segment)))
    .filter(Boolean));
}

/** One case-insensitive root is enough for two spellings to share a folder. */
function libraryRootsIgnoreCase(): boolean {
  return [Config.getMusicPath(), Config.getSpatialPath(), Config.getVideoPath()]
    .some((root) => root && isCaseInsensitivePath(root));
}

export function artistPathRelation(
  candidatePath: string,
  existingPath: string,
  ignoreCase = libraryRootsIgnoreCase(),
): ArtistPathConflict["relation"] | null {
  const [candidate, existing] = [candidatePath, existingPath]
    .map((value) => normalizeComparablePath(value, ignoreCase).normalize("NFC"));
  if (!candidate || !existing) return null;
  if (existing === candidate) return "same";
  if (candidate.startsWith(`${existing}/`)) return "child";
  return existing.startsWith(`${candidate}/`) ? "parent" : null;
}

export function findArtistPathConflict(candidatePath: string, artistId?: string | number | null, artistMbId?: string | null): ArtistPathConflict | null {
  const ignoreCase = libraryRootsIgnoreCase();
  const artists = db.prepare(`
    SELECT
      metadata.id AS metadata_id,
      metadata.name,
      metadata.mbid,
      membership.path
    FROM LibraryArtists membership
    JOIN ArtistMetadata metadata ON metadata.id = membership.artist_metadata_id
    WHERE membership.path IS NOT NULL
  `).all() as Array<{
    metadata_id: number;
    name: string | null;
    mbid?: string | null;
    path: string | null;
  }>;

  for (const artist of artists) {
    if (isSameCanonicalArtist(artist, artistId, artistMbId)) {
      continue;
    }

    const existingPath = String(artist.path || "").trim();
    if (!existingPath) {
      continue;
    }

    const relation = artistPathRelation(candidatePath, existingPath, ignoreCase);

    if (relation) {
      return {
        artistId: String(artist.mbid || artist.metadata_id),
        artistName: String(artist.name || "Unknown Artist"),
        path: existingPath,
        relation,
      };
    }
  }

  return null;
}

/** Relative artist-folder names on disk whose `{mbid-…}` suffix is this artist. */
export function findOnDiskArtistFoldersByMbid(mbid: string, root: string): string[] {
  const wanted = String(mbid || "").trim().toLowerCase();
  if (!wanted || !root) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (extractNamingMbid(entry.name) === wanted) found.push(entry.name);
  }
  return found;
}

/**
 * Desired artist folder from the naming template (translated display name).
 * Custom paths without this artist's `{mbid-…}` suffix stay as stored.
 */
export function resolveArtistFolderForExpectedPath(seed: ArtistFolderSeed): string {
  const desired = resolveArtistFolderFromTemplate({ ...seed, existingPath: null });
  const stored = String(seed.existingPath || "").trim();
  if (!stored) return desired;
  const storedMbid = extractNamingMbid(path.basename(stored));
  const artistMbid = String(seed.artistMbId || "").trim().toLowerCase();
  if (artistMbid && storedMbid === artistMbid) {
    // Same artist: follow the display name, unless the alias sync has not run
    // yet and the name is still the raw non-Latin MusicBrainz spelling.
    return artistLocaleAliasesPending(artistMbid, seed.artistName) ? stored : desired;
  }
  return stored;
}

/**
 * Import destination: reuse the on-disk folder of this MBID so a name change
 * cannot create a second folder. Rename later merges into the display name.
 */
export function resolveArtistFolderForImport(seed: ArtistFolderSeed, libraryRoot: string): string {
  const desired = resolveArtistFolderForExpectedPath(seed);
  const mbid = String(seed.artistMbId || "").trim().toLowerCase();
  if (!mbid) return desired;
  const existing = findOnDiskArtistFoldersByMbid(mbid, libraryRoot);
  if (existing.length === 0) return desired;
  const desiredBase = path.basename(desired);
  const desiredDir = path.dirname(desired);
  const matchDesired = existing.find((name) => name === desiredBase);
  if (matchDesired) {
    return !desiredDir || desiredDir === "." ? matchDesired : path.join(desiredDir, matchDesired);
  }
  if (isCaseInsensitivePath(libraryRoot)) {
    const caseMatch = existing.find((name) => name.toLowerCase() === desiredBase.toLowerCase());
    if (caseMatch) {
      const parentDir = !desiredDir || desiredDir === "." ? libraryRoot : path.join(libraryRoot, desiredDir);
      const fromPath = path.join(parentDir, caseMatch);
      const toPath = path.join(parentDir, desiredBase);
      try {
        if (sameDirectoryEntry(fromPath, toPath)) {
          renameToCanonicalCase(fromPath, toPath);
        }
      } catch (err) {
        console.warn("[ArtistPaths] Failed to rename artist folder to canonical case:", err);
      }
      return desired;
    }
  }
  const storedBase = path.basename(String(seed.existingPath || "").trim());
  const matchStored = storedBase ? existing.find((name) => name === storedBase) : undefined;
  const chosen = matchStored || existing[0];
  return !desiredDir || desiredDir === "." ? chosen : path.join(desiredDir, chosen);
}

export function resolveArtistFolderFromTemplate(seed: ArtistFolderSeed): string {
  const basePath = resolveArtistFolder(seed.artistName, seed.artistMbId, seed.artistDisambiguation);
  const baseConflict = findArtistPathConflict(basePath, seed.artistId, seed.artistMbId);

  if (!baseConflict && !artistPathExistsForOtherArtist(basePath, seed.artistId, seed.artistMbId)) {
    return basePath;
  }

  const baseSegments = splitArtistPath(basePath);
  const conflictSegments = splitArtistPath(baseConflict?.path || "");
  const disambiguatedSegmentIndex = baseConflict?.relation === "child" && conflictSegments.length > 0
    ? Math.min(conflictSegments.length - 1, baseSegments.length - 1)
    : Math.max(0, baseSegments.length - 1);

  for (const suffix of resolveCollisionSuffixes(seed)) {
    const candidatePath = buildDisambiguatedArtistPath(basePath, disambiguatedSegmentIndex, suffix);
    if (!artistPathConflictsForOtherArtist(candidatePath, seed.artistId, seed.artistMbId)) {
      return candidatePath;
    }
  }

  return buildDisambiguatedArtistPath(basePath, disambiguatedSegmentIndex, "(99)");
}

export function resolveArtistFolderForPersistence(seed: ArtistFolderSeed): string {
  const stored = resolveArtistFolderFromRecord({
    name: seed.artistName,
    mbid: seed.artistMbId ?? null,
    disambiguation: seed.artistDisambiguation ?? null,
    path: seed.existingPath ?? null,
  });

  if (String(seed.existingPath || "").trim()) {
    return stored;
  }

  return resolveArtistFolderFromTemplate(seed);
}

export function resolveArtistFolderForIdentityUpdate(seed: ArtistFolderSeed): {
  path: string;
  shouldReplaceExistingPath: boolean;
} {
  if (shouldReapplyArtistPathTemplate(seed)) {
    return {
      path: resolveArtistFolderFromTemplate({
        ...seed,
        existingPath: null,
      }),
      shouldReplaceExistingPath: true,
    };
  }

  return {
    path: resolveArtistFolderForPersistence(seed),
    shouldReplaceExistingPath: false,
  };
}

export function ensureEmptyArtistFoldersIfEnabled(relativeArtistPath: string): string[] {
  if (Config.getPathConfig().create_empty_artist_folders !== true) {
    return [];
  }

  const normalizedArtistPath = storedArtistFolder(relativeArtistPath);
  const filtering = Config.getFilteringConfig();
  const roots = Array.from(new Set([
    Config.getMusicPath(),
    filtering.include_spatial === true ? Config.getSpatialPath() : null,
    filtering.include_videos === true ? Config.getVideoPath() : null,
  ].filter(Boolean))) as string[];

  const ensured: string[] = [];
  for (const root of roots) {
    const target = path.join(root, normalizedArtistPath);
    fs.mkdirSync(target, { recursive: true });
    ensured.push(target);
  }

  return ensured;
}

export function shouldReapplyArtistPathTemplate(seed: ArtistFolderSeed): boolean {
  const existingPath = String(seed.existingPath || "").trim();
  if (!existingPath || !seed.artistMbId) {
    return false;
  }

  const currentTemplatePath = resolveArtistFolderFromTemplate({
    ...seed,
    existingPath: null,
  });

  if (normalizeComparablePath(existingPath) === normalizeComparablePath(currentTemplatePath)) {
    return false;
  }

  if (seed.artistId) {
    const obsoleteProviderIdPath = buildDisambiguatedArtistPath(
      currentTemplatePath,
      Math.max(0, splitArtistPath(currentTemplatePath).length - 1),
      `(${seed.artistId})`,
    );
    if (normalizeComparablePath(existingPath) === normalizeComparablePath(obsoleteProviderIdPath)) {
      return true;
    }
  }

  const legacyTemplatePath = resolveArtistFolderFromTemplate({
    ...seed,
    artistMbId: null,
    existingPath: null,
  });

  return normalizeComparablePath(existingPath) === normalizeComparablePath(legacyTemplatePath);
}
