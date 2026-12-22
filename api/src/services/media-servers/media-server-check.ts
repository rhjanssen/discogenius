import { db } from "../../database.js";
import type { MediaServer, MediaServerCheckContract } from "../../contracts/config.js";
import { getConfigSection } from "../config/config.js";
import { JellyfinClient } from "./jellyfin-client.js";
import { isInside, mediaServerPaths } from "./media-server-paths.js";
import { PlexClient } from "./plex-client.js";

const NAMES: Record<MediaServer, string> = { plex: "Plex", jellyfin: "Jellyfin" };

function musicFolders(): string[] {
  return db.prepare("SELECT DISTINCT root_path FROM Libraries WHERE enabled = 1 AND name <> 'Video' ORDER BY id")
    .pluck().all() as string[];
}

async function loadLibraries(server: MediaServer): Promise<MediaServerCheckContract["libraries"]> {
  const config = getConfigSection("media_servers")!;
  if (server === "jellyfin") return new JellyfinClient(config.jellyfin_url, config.jellyfin_api_key).getMusicLibraries();
  const sections = await new PlexClient(config.plex_url, config.plex_token).getMusicSections();
  return sections.map((section) => ({ id: section.key, title: section.title, folders: section.locations }));
}

/** Whether the server answers, and whether it knows the folders a scan would name. */
export async function checkMediaServer(server: MediaServer): Promise<MediaServerCheckContract> {
  const name = NAMES[server];
  let libraries: MediaServerCheckContract["libraries"];
  try {
    libraries = await loadLibraries(server);
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : null;
    const message = error instanceof Error ? error.message : String(error);
    return { status: "error", message: `${name} could not be reached: ${cause ?? message}`, libraries: [] };
  }
  const chosen = server === "plex" ? getConfigSection("media_servers")!.plex_music_section_id : "";
  const scanned = libraries.filter((library) => !chosen || library.id === chosen);
  if (scanned.length === 0) {
    return { status: "warning", message: `Connected, but ${name} has no music library${chosen && ` ${chosen}`}.`, libraries };
  }

  const { toServer } = mediaServerPaths(server);
  const known = scanned.flatMap((library) => library.folders);
  const unknown = musicFolders().map(toServer)
    .filter((folder) => !known.some((root) => isInside(folder, root)));
  return unknown.length === 0
    ? { status: "ok", message: `Connected. ${name} has your music folders.`, libraries }
    : {
      status: "warning",
      message: `Connected, but ${name} does not have ${unknown.join(" and ")}. Its music folders are ${known.join(", ")}.`,
      libraries,
    };
}
