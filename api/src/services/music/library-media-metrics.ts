import { deriveQuality } from "../mediafiles/audioUtils.js";
import { observedFactsFromFile } from "../providers/audio-facts.js";

export type UnmappedMediaFormat = {
    duration?: number | null;
    bitrate?: number | null;
    sampleRate?: number | null;
    bitsPerSample?: number | null;
    numberOfChannels?: number | null;
    codec?: string | null;
    codecProfile?: string | null;
};

/** What reading the file itself showed. Nothing is guessed from the extension. */
export function getUnmappedMediaMetrics(format: UnmappedMediaFormat | null | undefined) {
    const bitrate = typeof format?.bitrate === "number" ? Math.round(format.bitrate) : null;
    const sampleRate = typeof format?.sampleRate === "number" ? Math.round(format.sampleRate) : null;
    const channels = typeof format?.numberOfChannels === "number" ? Math.round(format.numberOfChannels) : null;
    const facts = observedFactsFromFile({ codec: format?.codec });
    const codec = facts.codec?.toUpperCase() ?? (String(format?.codec ?? "").trim() || null);
    // Readers report 16 bits for AAC and MP3 too, which have no bit depth.
    const bitDepth = facts.lossless !== false && typeof format?.bitsPerSample === "number" ? Math.round(format.bitsPerSample) : null;
    const quality = deriveQuality("", {
        codec: format?.codec ?? undefined,
        codecProfile: format?.codecProfile ?? undefined,
        channels: channels ?? undefined,
        bitDepth: bitDepth ?? undefined,
        sampleRate: sampleRate ?? undefined,
        bitrate: bitrate ?? undefined,
    });

    return {
        duration: typeof format?.duration === "number" ? Math.round(format.duration) : null,
        bitrate,
        sampleRate,
        bitDepth,
        channels,
        codec,
        ...(format?.codecProfile ? { codecProfile: format.codecProfile } : {}),
        audioQuality: quality === "UNKNOWN" ? null : quality,
    };
}
