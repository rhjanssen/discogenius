import { getConfigSection } from "../config/config.js";
import type { MediaServer } from "../../contracts/config.js";

export const normalizeFolder = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");

/** Windows folders, and only those, are the same in any case. */
const comparable = (folder: string) => {
  const normalized = normalizeFolder(folder);
  return `${/^([a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized}/`;
};

export const isInside = (folder: string, root: string) => comparable(folder).startsWith(comparable(root));

function replaceRoot(folder: string, from: string, to: string): string {
  if (!from.trim() || !to.trim() || !isInside(folder, from)) return folder;
  return `${normalizeFolder(to)}${normalizeFolder(folder).slice(normalizeFolder(from).length)}`;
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
