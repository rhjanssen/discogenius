import type { MediaServer, MediaServerFolderKey } from "../../contracts/config.js";
import { MEDIA_SERVER_FOLDERS } from "../../contracts/config.js";
import { Config, getConfigSection } from "../config/config.js";

const normalizeFolder = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");

/** Windows folders, and only those, are the same in any case. */
const comparable = (folder: string) => {
  const normalized = normalizeFolder(folder);
  return `${/^([a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized}/`;
};

export const isInside = (folder: string, root: string) => comparable(folder).startsWith(comparable(root));

export interface MediaServerFolder {
  key: MediaServerFolderKey;
  /** The library's folder as Discogenius names it. */
  local: string;
  /** The same folder as the media server names it. */
  remote: string;
}

export function mediaServerFolders(server: MediaServer): MediaServerFolder[] {
  const config = getConfigSection("media_servers")!;
  const local = { music: Config.getMusicPath(), spatial: Config.getSpatialPath(), video: Config.getVideoPath() };
  return MEDIA_SERVER_FOLDERS.map((key) => ({ key, local: local[key], remote: config[`${server}_${key}_path`] || local[key] }));
}

function rename(folder: string, folders: MediaServerFolder[], from: "local" | "remote", to: "local" | "remote"): string | null {
  const [root] = folders.filter((candidate) => isInside(folder, candidate[from]))
    .sort((left, right) => right[from].length - left[from].length);
  return root ? `${normalizeFolder(root[to])}${normalizeFolder(folder).slice(normalizeFolder(root[from]).length)}` : null;
}

/** Null for a folder that is in no library. */
export const toRemoteFolder = (folder: string, folders: MediaServerFolder[]) => rename(folder, folders, "local", "remote");
export const toLocalFolder = (folder: string, folders: MediaServerFolder[]) => rename(folder, folders, "remote", "local");
