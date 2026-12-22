export type TrackPlaybackSource = "local" | "provider";

export function isLocalAudioLibraryFile(file: {
  file_type?: string | null;
} | null | undefined): boolean {
  if (!file) return false;
  const type = String(file.file_type || "track").trim().toLowerCase();
  return type === "track" || type === "audio";
}

export function selectTrackPlaybackSource(options: {
  hasLocalAudioFile: boolean;
  forceProviderPreview: boolean;
}): TrackPlaybackSource {
  if (options.forceProviderPreview) {
    return "provider";
  }

  return options.hasLocalAudioFile ? "local" : "provider";
}

const needsAlacTranscode = (file: { codec?: string | null }, canPlayType: (mimeType: string) => string) =>
  normalizeCodec(file.codec) === "alac" && !canPlayType('audio/mp4; codecs="alac"');

const isSpatialCodec = (file: { codec?: string | null }) => /^(?:e?ac[34]|ec3)/u.test(normalizeCodec(file.codec));

/** The server converts spatial files for every browser, and ALAC for browsers that cannot decode it. */
export function needsTranscode(file: { codec?: string | null }, canPlayType: (mimeType: string) => string): boolean {
  return isSpatialCodec(file) || needsAlacTranscode(file, canPlayType);
}

const normalizeCodec = (codec: string | null | undefined) => String(codec || "").toLowerCase().replace(/[^a-z0-9]/gu, "");

/**
 * Local audio files in the order to try them. Spatial files come after stereo
 * ones because the server has to transcode them; ALAC comes last in browsers
 * that cannot decode it. Files that already failed are tried last.
 */
export function rankLocalAudioFiles<T extends { id: number; file_type?: string | null; codec?: string | null }>(
  files: readonly T[],
  options: { canPlayType: (mimeType: string) => string; failedFileIds: ReadonlySet<number> },
): T[] {
  const score = (file: T): number => {
    if (options.failedFileIds.has(file.id)) return 0;
    if (needsAlacTranscode(file, options.canPlayType)) return 1;
    return isSpatialCodec(file) ? 2 : 3;
  };
  return files.filter(isLocalAudioLibraryFile).sort((left, right) => score(right) - score(left));
}
