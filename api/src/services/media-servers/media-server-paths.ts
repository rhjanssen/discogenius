import { db } from "../../database.js";
import type { MediaServer, MediaServerFolderKey } from "../../contracts/config.js";
import { MEDIA_SERVER_FOLDERS } from "../../contracts/config.js";
import { Config, getConfigSection } from "../config/config.js";
import type { MediaServerFolder } from "./folder-mapping.js";

const LIBRARY_NAMES: Record<MediaServerFolderKey, string> = { music: "Stereo", spatial: "Spatial", video: "Video" };

export function mediaServerFolders(
  server: MediaServer,
  options?: { enabledOnly?: boolean },
): MediaServerFolder[] {
  const config = getConfigSection("media_servers")!;
  const local = { music: Config.getMusicPath(), spatial: Config.getSpatialPath(), video: Config.getVideoPath() };
  const all = MEDIA_SERVER_FOLDERS.map((key) => ({ key, local: local[key], remote: config[`${server}_${key}_path`] || local[key] }));
  if (!options?.enabledOnly) return all;
  const enabled = new Set(db.prepare("SELECT name FROM Libraries WHERE enabled = 1").pluck().all() as string[]);
  return all.filter(({ key }) => enabled.has(LIBRARY_NAMES[key])
    && (key !== "video" || Config.getPathConfig().video_folder_layout !== "inline_only"));
}
