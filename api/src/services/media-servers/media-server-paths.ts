import type { MediaServer } from "../../contracts/config.js";
import { MEDIA_SERVER_FOLDERS } from "../../contracts/config.js";
import { Config, getConfigSection } from "../config/config.js";
import type { MediaServerFolder } from "./folder-mapping.js";

export function mediaServerFolders(server: MediaServer): MediaServerFolder[] {
  const config = getConfigSection("media_servers")!;
  const local = { music: Config.getMusicPath(), spatial: Config.getSpatialPath(), video: Config.getVideoPath() };
  return MEDIA_SERVER_FOLDERS.map((key) => ({ key, local: local[key], remote: config[`${server}_${key}_path`] || local[key] }));
}
