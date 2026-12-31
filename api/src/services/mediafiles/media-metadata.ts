import path from "node:path";
import { parseFile, type IAudioMetadata, type IOptions } from "music-metadata";

export const OGG_EXTENSIONS = new Set([".ogg", ".oga", ".opus"]);

/**
 * Read the tags of a media file. music-metadata stops after twelve Ogg pages
 * unless it has to know the length, which cuts the tags off within a cover.
 */
export function readMediaMetadata(filePath: string, options: IOptions = {}): Promise<IAudioMetadata> {
  const isOgg = OGG_EXTENSIONS.has(path.extname(filePath).toLowerCase());
  return parseFile(filePath, isOgg ? { ...options, duration: true } : options);
}
