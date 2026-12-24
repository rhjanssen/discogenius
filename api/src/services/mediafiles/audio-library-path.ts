import path from "node:path";
import { isSpatialAudioQuality, normalizeQualityTag } from "../../utils/spatial-audio.js";

function sameResolvedPath(left: string, right: string): boolean {
  return path.resolve(left) === path.resolve(right);
}

/**
 * When stereo and spatial audio share a folder, a spatial file always carries
 * its format in its name. It never meets a stereo .m4a, and its lyrics, which
 * players find by file name, are its own.
 */
export function renderAudioRelativePathForLibrary(options: {
  relativePath: string;
  quality?: string | null;
  musicRoot: string;
  spatialRoot: string;
}): string {
  if (
    !isSpatialAudioQuality(options.quality)
    || !sameResolvedPath(options.musicRoot, options.spatialRoot)
  ) {
    return options.relativePath;
  }

  const parsed = path.parse(options.relativePath);
  const format = normalizeQualityTag(options.quality);
  const suffix = ` [${format.includes("ATMOS") ? "Dolby Atmos" : format.includes("360") ? "360 Reality Audio" : "Spatial"}]`;
  if (parsed.name.endsWith(suffix)) {
    return options.relativePath;
  }

  return path.join(parsed.dir, `${parsed.name}${suffix}${parsed.ext}`);
}
