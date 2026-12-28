import fs from "node:fs";
import path from "node:path";
import { getConfigSection } from "../config/config.js";
import { JellyfinClient } from "./jellyfin-client.js";
import { isInside, toRemoteFolder } from "./folder-mapping.js";
import { mediaServerFolders } from "./media-server-paths.js";
import { extractMusicBrainzIdFromPlexGuids, PlexClient } from "./plex-client.js";

/** An album is many file changes; the media servers hear of its folder once. */
const COLLECT_MS = 30_000;

interface VideoArtistChange {
  name: string;
  mbid: string | null;
}

const changedFolders = new Set<string>();
const changedVideoArtists = new Map<string, VideoArtistChange>();
let timer: NodeJS.Timeout | null = null;

function scheduleFlush(): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    void tellMediaServers();
  }, COLLECT_MS);
  timer.unref();
}

/** Called where a file is put in, replaced in or taken out of a folder. Folders outside the libraries are ignored later. */
export function libraryFoldersChanged(...folders: string[]): void {
  for (const folder of folders) changedFolders.add(path.resolve(folder));
  scheduleFlush();
}

/** Plex only discovers newly added music videos after refreshing the artist item, batched per artist. */
export function libraryVideoArtistChanged(artist: { name?: string | null; mbid?: string | null }): void {
  const name = String(artist.name ?? "").trim();
  const mbid = String(artist.mbid ?? "").trim().toLowerCase() || null;
  if (!name) return;
  const key = mbid ?? `name:${name.toLowerCase()}`;
  changedVideoArtists.set(key, { name, mbid });
  scheduleFlush();
}

/** A removed folder is found by scanning the one it was in, up to the artist's folder. */
async function closestExisting(folder: string, root: string): Promise<string> {
  let current = folder;
  const isBelowArtist = () => !isInside(root, path.dirname(current));
  while (isBelowArtist() && !(await fs.promises.access(current).then(() => true, () => false))) current = path.dirname(current);
  return current;
}

export async function tellMediaServers(): Promise<void> {
  const changed = [...changedFolders];
  changedFolders.clear();
  const videoArtists = [...changedVideoArtists.values()];
  changedVideoArtists.clear();
  try {
    const config = getConfigSection("media_servers")!;
    const plex = config.plex_enabled && config.plex_url && config.plex_token;
    const jellyfin = config.jellyfin_enabled && config.jellyfin_url && config.jellyfin_api_key;
    if (!plex && !jellyfin) return;

    const roots = mediaServerFolders("plex").map((folder) => folder.local);
    const folders = new Set<string>();
    for (const folder of changed) {
      const root = roots.filter((candidate) => isInside(folder, candidate)).sort((left, right) => right.length - left.length)[0];
      if (root && !isInside(root, folder)) folders.add(await closestExisting(folder, root));
    }
    if (folders.size === 0 && (!plex || videoArtists.length === 0)) return;
    if (plex) {
      await scanAndRefreshInPlex(new PlexClient(config.plex_url, config.plex_token), [...folders], videoArtists).catch(warn("Plex"));
    }
    if (jellyfin && folders.size > 0) {
      const libraries = mediaServerFolders("jellyfin");
      await new JellyfinClient(config.jellyfin_url, config.jellyfin_api_key)
        .notifyFoldersChanged([...folders].map((folder) => toRemoteFolder(folder, libraries)!)).catch(warn("Jellyfin"));
    }
  } catch (error) {
    warn("Media servers")(error);
  }
}

const warn = (name: string) => (error: unknown) => {
  console.warn(`[MediaServers] ${name} could not be told about changed folders: ${error instanceof Error ? error.message : String(error)}`);
};

/** Scans each changed folder in the Plex libraries containing it, and refreshes artists that gained a music video. */
async function scanAndRefreshInPlex(
  plex: PlexClient,
  folders: string[],
  videoArtists: VideoArtistChange[],
): Promise<void> {
  const libraries = mediaServerFolders("plex");
  const sections = await plex.getSections();
  for (const folder of folders) {
    const remote = toRemoteFolder(folder, libraries);
    if (!remote) continue;
    for (const section of sections) {
      if (!section.locations.some((location) => isInside(remote, location))) continue;
      await plex.scanFolder(section.key, remote).catch((error) => {
        console.warn(`[MediaServers] Plex could not scan ${remote}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }
  if (videoArtists.length === 0) return;
  const artistSections = sections.filter((section) => section.type === "artist");
  const keysToRefresh = new Set<string>();
  for (const artist of videoArtists) {
    const targetName = artist.name.toLowerCase();
    for (const section of artistSections) {
      const candidates = await plex.findArtistsByTitle(section.key, artist.name);
      const mbidMatches = artist.mbid
        ? candidates.filter((item) => extractMusicBrainzIdFromPlexGuids(item.guid, item.guids) === artist.mbid)
        : [];
      const matches = mbidMatches.length > 0
        ? mbidMatches
        : candidates.filter((item) => {
          if (item.title.trim().toLowerCase() !== targetName) return false;
          if (!artist.mbid) return true;
          return !extractMusicBrainzIdFromPlexGuids(item.guid, item.guids);
        });
      for (const match of matches) keysToRefresh.add(match.ratingKey);
    }
  }
  for (const key of keysToRefresh) await plex.refreshItem(key);
}
