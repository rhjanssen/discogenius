import { statfs } from "node:fs/promises";
import { Config, getConfigSection } from "../config/config.js";

const GIB = 1024 ** 3;

/** Why nothing is added to the disk now, or null while every folder has the room that has to stay free. */
export async function freeSpaceShortage(): Promise<string | null> {
  const minimum = getConfigSection("path").minimum_free_space_gb;
  for (const folder of [Config.getMusicPath(), Config.getSpatialPath(), Config.getVideoPath(), Config.getDownloadPath()]) {
    // A library that is off may have no folder; the health check reports one that is missing.
    const disk = await statfs(folder).catch(() => null);
    if (!disk) continue;
    const free = disk.bavail * disk.bsize / GIB;
    if (free < minimum) {
      return `${folder} has ${free.toFixed(0)} GB free. At least ${minimum} GB has to stay free (Settings, Media management).`;
    }
  }
  return null;
}
