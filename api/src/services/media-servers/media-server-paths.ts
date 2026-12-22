import { getConfigSection } from "../config/config.js";
import type { MediaServer } from "../../contracts/config.js";

export const normalizeFolder = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");

function replaceRoot(folder: string, from: string, to: string): string {
  const [normalized, root] = [normalizeFolder(folder), normalizeFolder(from)];
  if (!root || !to.trim()) return folder;
  return normalized === root || normalized.startsWith(`${root}/`)
    ? `${normalizeFolder(to)}${normalized.slice(root.length)}`
    : folder;
}

/** A media server in another container can have the same folder under another name. */
export function mediaServerPaths(server: MediaServer) {
  const config = getConfigSection("media_servers")!;
  const [from, to] = server === "plex"
    ? [config.plex_path_from, config.plex_path_to]
    : [config.jellyfin_path_from, config.jellyfin_path_to];
  return {
    toServer: (folder: string) => replaceRoot(folder, from, to),
    toLocal: (folder: string) => replaceRoot(folder, to, from),
  };
}
