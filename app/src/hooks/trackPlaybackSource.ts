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

const ALAC_MIME_TYPE = 'audio/mp4; codecs="alac"';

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
    const codec = String(file.codec || "").toLowerCase().replace(/[^a-z0-9]/gu, "");
    if (codec === "alac") return options.canPlayType(ALAC_MIME_TYPE) ? 3 : 1;
    return /^(?:e?ac[34]|ec3)/u.test(codec) ? 2 : 3;
  };
  return files.filter(isLocalAudioLibraryFile).sort((left, right) => score(right) - score(left));
}
