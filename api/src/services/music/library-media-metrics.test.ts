import assert from "node:assert/strict";
import { test } from "node:test";
import { getUnmappedMediaMetrics } from "./library-media-metrics.js";

const facts = (format: Parameters<typeof getUnmappedMediaMetrics>[0]) => {
  const { codec, bitDepth, audioQuality } = getUnmappedMediaMetrics(format);
  return { codec, bitDepth, audioQuality };
};

test("a file's quality is what its audio stream shows", () => {
  assert.deepEqual(facts({ codec: "MPEG-4/AAC", bitsPerSample: 16, sampleRate: 44_100, bitrate: 128_000, numberOfChannels: 2 }),
    { codec: "AAC", bitDepth: null, audioQuality: "LOW" }, "AAC has no bit depth");
  assert.deepEqual(facts({ codec: "FLAC", bitsPerSample: 24, sampleRate: 96_000, numberOfChannels: 2 }),
    { codec: "FLAC", bitDepth: 24, audioQuality: "HIRES_LOSSLESS" });
  assert.deepEqual(facts({ codec: "eac3", codecProfile: "Dolby Digital Plus + Dolby Atmos", sampleRate: 48_000, numberOfChannels: 6 }),
    { codec: "EAC3", bitDepth: null, audioQuality: "DOLBY_ATMOS" });
  assert.deepEqual(facts(undefined), { codec: null, bitDepth: null, audioQuality: null }, "nothing is guessed for an unreadable file");
});
