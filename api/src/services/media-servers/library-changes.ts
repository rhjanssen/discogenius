import fs from "node:fs";
import path from "node:path";
import { getConfigSection } from "../config/config.js";
import { JellyfinClient } from "./jellyfin-client.js";
import { isInside, toRemoteFolder } from "./folder-mapping.js";
import { mediaServerFolders } from "./media-server-paths.js";
import { PlexClient } from "./plex-client.js";

/** An album is many file changes; the media servers hear of its folder once. */
const COLLECT_MS = 30_000;

const changedFolders = new Set<string>();
let timer: NodeJS.Timeout | null = null;

/** Called where a file is put in, replaced in or taken out of a folder. Folders outside the libraries are ignored later. */
export function libraryFoldersChanged(...folders: string[]): void {
  for (const folder of folders) changedFolders.add(path.resolve(folder));
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    void tellMediaServers();
  }, COLLECT_MS);
  timer.unref();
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
    if (folders.size === 0) return;
    if (plex) await scanInPlex(new PlexClient(config.plex_url, config.plex_token), [...folders]).catch(warn("Plex"));
    if (jellyfin) {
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

/** Scans each folder in the Plex libraries that contain it. */
async function scanInPlex(plex: PlexClient, folders: string[]): Promise<void> {
  const libraries = mediaServerFolders("plex");
  const sections = await plex.getSections();
  for (const folder of folders) {
    const remote = toRemoteFolder(folder, libraries)!;
    for (const section of sections) {
      if (section.locations.some((location) => isInside(remote, location))) await plex.scanFolder(section.key, remote);
    }
  }
}
