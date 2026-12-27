import type { MediaServerFolderKey } from "../../contracts/config.js";

export const normalizeFolder = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");

const isWindowsPath = (normalized: string) => /^([a-z]:|\/\/)/i.test(normalized);

/** Slash-normalized path for matching local and media-server file paths; case-folded only for Windows paths. */
export const comparablePath = (value: string) => {
  const normalized = normalizeFolder(value);
  return isWindowsPath(normalized) ? normalized.toLowerCase() : normalized;
};

export const isInside = (folder: string, root: string) => {
  const normalizedRoot = normalizeFolder(root);
  if (!normalizedRoot) return false;
  return `${comparablePath(folder)}/`.startsWith(`${comparablePath(normalizedRoot)}/`);
};

export interface MediaServerFolder {
  key: MediaServerFolderKey;
  /** The library's folder as Discogenius names it. */
  local: string;
  /** The same folder as the media server names it. */
  remote: string;
}

function rename(folder: string, folders: MediaServerFolder[], from: "local" | "remote", to: "local" | "remote"): string | null {
  const [root] = folders.filter((candidate) => isInside(folder, candidate[from]))
    .sort((left, right) => right[from].length - left[from].length);
  return root ? `${normalizeFolder(root[to])}${normalizeFolder(folder).slice(normalizeFolder(root[from]).length)}` : null;
}

/** Null for a folder that is in no library. */
export const toRemoteFolder = (folder: string, folders: MediaServerFolder[]) => rename(folder, folders, "local", "remote");
export const toLocalFolder = (folder: string, folders: MediaServerFolder[]) => rename(folder, folders, "remote", "local");
