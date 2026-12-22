import { describe, expect, it } from "vitest";
import { isLocalAudioLibraryFile, needsTranscode, rankLocalAudioFiles, selectTrackPlaybackSource } from "./trackPlaybackSource";

describe("isLocalAudioLibraryFile", () => {
  it("treats a missing file_type as an audio track", () => {
    expect(isLocalAudioLibraryFile({ id: 1 } as { file_type?: string })).toBe(true);
  });

  it("ignores lyrics and video sidecars", () => {
    expect(isLocalAudioLibraryFile({ file_type: "lyrics" })).toBe(false);
    expect(isLocalAudioLibraryFile({ file_type: "video" })).toBe(false);
  });
});

describe("selectTrackPlaybackSource", () => {
  it("prefers a downloaded local audio file even when provider preview metadata exists", () => {
    expect(selectTrackPlaybackSource({
      hasLocalAudioFile: true,
      forceProviderPreview: false,
    })).toBe("local");
  });

  it("uses a provider preview when no local audio file exists", () => {
    expect(selectTrackPlaybackSource({
      hasLocalAudioFile: false,
      forceProviderPreview: false,
    })).toBe("provider");
  });

  it("allows the compatibility fallback to bypass an unplayable local file", () => {
    expect(selectTrackPlaybackSource({
      hasLocalAudioFile: true,
      forceProviderPreview: true,
    })).toBe("provider");
  });
});

describe("rankLocalAudioFiles", () => {
  const files = [
    { id: 1, file_type: "track", codec: "ALAC" },
    { id: 2, file_type: "track", codec: "eac3" },
    { id: 3, file_type: "lyrics" },
    { id: 4, file_type: "track", codec: "MPEG 1 Layer 3" },
  ];
  const order = (support: string, failed: number[] = []) => rankLocalAudioFiles(files, {
    canPlayType: () => support,
    failedFileIds: new Set(failed),
  }).map((file) => file.id);

  it("puts undecodable ALAC after stereo and transcoded spatial files", () => {
    expect(order("")).toEqual([4, 2, 1]);
  });

  it("keeps the library order when the browser decodes ALAC", () => {
    expect(order("probably")).toEqual([1, 4, 2]);
  });

  it("tries a failed file last", () => {
    expect(order("", [4])).toEqual([2, 1, 4]);
  });
});

describe("needsTranscode", () => {
  const chrome = () => "";
  const safari = () => "probably";

  it("follows the server: spatial files always, ALAC only where the browser cannot decode it", () => {
    expect(needsTranscode({ codec: "EAC3" }, safari)).toBe(true);
    expect(needsTranscode({ quality: "DOLBY_ATMOS", extension: "m4a" }, safari)).toBe(true);
    expect(needsTranscode({ extension: ".ac4" }, safari)).toBe(true);
    expect(needsTranscode({ codec: "ALAC", extension: "m4a" }, chrome)).toBe(true);
    expect(needsTranscode({ codec: "ALAC", extension: "m4a" }, safari)).toBe(false);
    expect(needsTranscode({ codec: "FLAC", quality: "HIRES_LOSSLESS" }, chrome)).toBe(false);
  });
});
